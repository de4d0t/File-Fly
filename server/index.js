import express from 'express';
import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { getDeviceConfig, getPrimaryLocalIP, getLocalIPAddresses, getDeviceOS } from './networkUtils.js';
import { PeerDiscovery } from './discovery.js';
import { TransferEngine } from './transferEngine.js';
import { createRouter } from './routes.js';
import { MdnsResponder } from './mdnsResponder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 53316;

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Load configuration
const config = getDeviceConfig();

// Initialize mDNS Local Hostname Responder
const mdnsResponder = new MdnsResponder(['fly.local'], PORT);

// Connected clients registry: ws -> { id, name, visible, os, ip, isLocalHost }
const socketClientMap = new Map();

let hostUIDisconnectTimer = null;

/**
 * Tracks whether the laptop's browser page or app is actively open and updates peers
 */
function updateHostUIStatus() {
  const hasLocal = Array.from(socketClientMap.values()).some((c) => c.isLocalHost);
  if (hasLocal) {
    if (hostUIDisconnectTimer) {
      clearTimeout(hostUIDisconnectTimer);
      hostUIDisconnectTimer = null;
    }
    discovery.setHostUIActive(true);
    dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
  } else {
    // 1.5s grace period so a page refresh (F5) doesn't cause peer flicker on other devices
    if (!hostUIDisconnectTimer) {
      hostUIDisconnectTimer = setTimeout(() => {
        hostUIDisconnectTimer = null;
        const stillHasLocal = Array.from(socketClientMap.values()).some((c) => c.isLocalHost);
        if (!stillHasLocal) {
          discovery.setHostUIActive(false);
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        }
      }, 1500);
    }
  }
}

/**
 * Sends event to specific targeted client IDs, or broadcasts to all if targetIds is null
 */
function dispatchEvent(type, payload, targetIds = null) {
  const message = JSON.stringify({ type, payload });

  for (const [ws, clientMeta] of socketClientMap.entries()) {
    if (ws.readyState === WebSocket.OPEN) {
      if (
        targetIds === null || 
        targetIds.includes(clientMeta.id) ||
        (clientMeta.isLocalHost && (targetIds.includes(config.id) || targetIds.includes('host')))
      ) {
        ws.send(message);
      }
    }
  }
}

// Initialize transfer engine with targeted event dispatcher
const transferEngine = new TransferEngine(config, ({ type, payload, targetIds }) => {
  dispatchEvent(type, payload, targetIds);
});

// Initialize peer discovery
const discovery = new PeerDiscovery(
  config,
  PORT,
  (peersList) => {
    dispatchEvent('PEERS_UPDATE', peersList, null);
  },
  (status) => {
    dispatchEvent('SCAN_STATUS', status, null);
  }
);

// Helper to restrict CORS & cross-origin requests to local network / localhost origins only
function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local')
    ) {
      return true;
    }
    // Private RFC1918 & link-local IPv4 ranges
    if (
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
      return true;
    }
    const localIPs = getLocalIPAddresses().map((a) => a.address);
    if (localIPs.includes(host)) return true;
  } catch (_) {}
  return false;
}

// Setup Express Middlewares (LAN & Localhost origins only — blocks external website CSRF to localhost)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ error: 'Forbidden: Cross-origin access restricted to local network' });
  }
  next();
});
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) return callback(null, true);
      return callback(null, false);
    },
  })
);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// API Routes
const verifyRemoteClient = (clientId, reqIP) => {
  if (!clientId) return false;
  for (const meta of socketClientMap.values()) {
    if (meta.id === clientId && meta.ip === reqIP) return true;
  }
  const peer = discovery.peers.get(clientId);
  if (peer && peer.ip === reqIP) return true;
  return false;
};

const apiRouter = createRouter(config, discovery, transferEngine, PORT, verifyRemoteClient);
app.use('/api', apiRouter);
app.use('/transfer', apiRouter);

// Serve Static Assets & Frontend (Vite build output & public)
const publicPath = path.join(__dirname, '..', 'public');
app.use(express.static(publicPath));

const distPath = path.join(__dirname, '..', 'dist');
app.use(express.static(distPath, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// Fallback for SPA routing or dev mode redirect to Vite
app.get('*', (req, res) => {
  const indexHtml = path.join(distPath, 'index.html');
  if (fs.existsSync(indexHtml)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(indexHtml);
  }
  // In dev mode if dist hasn't been built, redirect to Vite dev server
  const host = (req.headers.host || '').split(':')[0] || 'localhost';
  res.redirect(`http://${host}:5173${req.url}`);
});

// WebSocket Connection Handling
wss.on('connection', (ws, req) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    ws.close(1008, 'Forbidden origin');
    return;
  }

  const rawClientIP = req.socket.remoteAddress?.replace(/^::ffff:/, '') || req.headers['x-forwarded-for'] || '127.0.0.1';
  const primaryHostIP = getPrimaryLocalIP();
  const localIPs = getLocalIPAddresses().map((a) => a.address);
  const isLocalHost = rawClientIP === '127.0.0.1' || rawClientIP === '::1' || rawClientIP === primaryHostIP || rawClientIP === 'localhost' || localIPs.includes(rawClientIP);

  // Initial client meta
  socketClientMap.set(ws, {
    id: isLocalHost ? config.id : null,
    name: isLocalHost ? config.name : 'Unknown Device',
    visible: isLocalHost ? config.visible : true,
    os: getDeviceOS(),
    ip: rawClientIP,
    isLocalHost,
    lastSeen: Date.now(),
  });

  if (isLocalHost) {
    updateHostUIStatus();
  }

  // Send initial state to newly connected client
  ws.send(
    JSON.stringify({
      type: 'INIT_STATE',
      payload: {
        isLocalHost,
        clientIP: rawClientIP,
        hostDevice: {
          id: config.id,
          name: config.name,
          visible: config.visible,
          os: getDeviceOS(),
          ip: primaryHostIP,
          port: PORT,
          isHost: true,
          downloadsDir: isLocalHost ? config.downloadsDir : undefined,
        },
        peers: discovery.getPeersList(),
        history: isLocalHost ? transferEngine.getHistoryForParty(config.id, true, true) : [],
      },
    })
  );

  ws.on('pong', () => {
    const clientMeta = socketClientMap.get(ws);
    if (clientMeta) {
      clientMeta.lastSeen = Date.now();
      if (clientMeta.id && discovery.peers.has(clientMeta.id)) {
        discovery.peers.get(clientMeta.id).lastSeen = Date.now();
      }
    }
  });

  ws.on('message', (messageBuffer) => {
    try {
      const { type, payload } = JSON.parse(messageBuffer.toString('utf8'));
      const clientMeta = socketClientMap.get(ws);
      if (clientMeta) {
        clientMeta.lastSeen = Date.now();
        if (clientMeta.id && discovery.peers.has(clientMeta.id)) {
          discovery.peers.get(clientMeta.id).lastSeen = Date.now();
        }
      }

      if (type === 'PING') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'PONG' }));
        }
        return;
      }

      if (type === 'UNREGISTER_PEER') {
        const clientMeta = socketClientMap.get(ws);
        const clientId = payload.id || clientMeta?.id;
        if (clientId) {
          const hasOtherSockets = Array.from(socketClientMap.values()).some(
            (c) => c !== clientMeta && ((c.id && c.id === clientId) || (c.ip && c.ip === rawClientIP))
          );
          if (!hasOtherSockets) {
            discovery.removePeer(clientId, rawClientIP);
            dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
          }
        }
        return;
      }

      if (type === 'CLIENT_VISIBILITY') {
        const clientMeta = socketClientMap.get(ws);
        const clientId = payload.id || clientMeta?.id;
        const inBackground = Boolean(payload.inBackground);

        if (clientMeta) {
          clientMeta.inBackground = inBackground;
          clientMeta.lastSeen = Date.now();
        }

        // Keep peer active even when running in background, while respecting stealth mode (visible === false)
        // Peer will only be removed when the user actually closes/deletes the tab/window (ws close or UNREGISTER_PEER) or hides visibility.
        if (clientId && clientId !== config.id && !clientMeta?.isLocalHost && clientMeta?.visible !== false) {
          discovery.addOrUpdatePeer({
            id: clientId,
            name: clientMeta?.name || 'Device',
            ip: rawClientIP,
            port: PORT,
            os: clientMeta?.os || 'windows',
            visible: true,
            isWebClient: true,
            lastSeen: Date.now(),
          });
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        }
        return;
      }

      if (type === 'REGISTER_PEER') {
        const clientMeta = socketClientMap.get(ws);
        const clientId = payload.id;
        const clientName = payload.name || 'Device';
        const isVisible = payload.visible !== false;
        const clientOS = payload.os || 'windows';

        if (clientMeta) {
          clientMeta.id = clientId;
          clientMeta.name = clientName;
          clientMeta.visible = isVisible;
          clientMeta.os = clientOS;
        }

        if (clientId && clientId !== config.id) {
          // Remove any duplicate / ghost peers from the same physical IP
          for (const [existingId, p] of discovery.peers.entries()) {
            if (p.ip === rawClientIP && existingId !== clientId) {
              discovery.peers.delete(existingId);
            }
          }

          if (isVisible) {
            discovery.addOrUpdatePeer({
              id: clientId,
              name: clientName,
              ip: rawClientIP,
              port: PORT,
              os: clientOS,
              visible: true,
              isWebClient: true,
              lastSeen: Date.now(),
            });
          } else {
            discovery.removePeer(clientId, rawClientIP);
          }
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);

          // Send transfers relevant to this specific client so remote device history is never empty
          if (!clientMeta?.isLocalHost) {
            const clientHistory = transferEngine.getHistoryForParty(clientId, false, true);
            if (clientHistory.length > 0 && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'CLIENT_HISTORY', payload: clientHistory }));
            }
          }
        }
      } else if (type === 'SET_VISIBILITY') {
        const clientMeta = socketClientMap.get(ws);
        const targetId = payload.id || clientMeta?.id;
        const isVisible = Boolean(payload.visible);

        if (targetId && targetId !== config.id) {
          if (clientMeta?.id && targetId !== clientMeta.id) return;
          if (clientMeta) clientMeta.visible = isVisible;
          if (isVisible) {
            discovery.addOrUpdatePeer({
              id: targetId,
              name: clientMeta?.name || 'حاسوب / هاتف',
              ip: rawClientIP,
              port: PORT,
              os: clientMeta?.os || 'windows',
              visible: true,
              isWebClient: true,
              lastSeen: Date.now(),
            });
          } else {
            discovery.removePeer(targetId, rawClientIP);
          }
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        } else if (clientMeta?.isLocalHost) {
          discovery.setVisibility(isVisible);
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        }
      } else if (type === 'SET_NAME') {
        const clientMeta = socketClientMap.get(ws);
        const targetId = payload.id || clientMeta?.id;
        const newName = (payload.name || '').trim();

        if (!newName) return;

        if (targetId && targetId !== config.id) {
          if (clientMeta?.id && targetId !== clientMeta.id) return;
          if (clientMeta) clientMeta.name = newName;
          if (discovery.peers.has(targetId)) {
            const peer = discovery.peers.get(targetId);
            peer.name = newName;
          }
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        } else if (clientMeta?.isLocalHost) {
          discovery.setName(newName);
          dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
        }
      } else if (type === 'CLIPBOARD_SHARE') {
        const clientMeta = socketClientMap.get(ws);
        const cleanText = typeof payload?.text === 'string' ? payload.text.trim() : '';
        if (!cleanText || cleanText.length > 100000 || !payload?.recipient) return;

        const senderId = clientMeta?.isLocalHost ? config.id : (clientMeta?.id || payload.sender?.id);
        const senderName = clientMeta?.isLocalHost ? config.name : (clientMeta?.name || payload.sender?.name || 'جهاز متصل');
        const senderOS = clientMeta?.os || payload.sender?.os || 'browser';

        const recipient = payload.recipient;
        const isTargetingHost = recipient.id === config.id || !recipient.id || recipient.id === 'host';
        const targetIds = isTargetingHost ? [config.id, 'host'] : [recipient.id];

        dispatchEvent('CLIPBOARD_SHARE', {
          id: payload.id || crypto.randomUUID(),
          sender: {
            id: senderId,
            name: senderName,
            os: senderOS,
            ip: rawClientIP,
          },
          recipient: {
            id: recipient.id,
            name: recipient.name || config.name,
          },
          text: cleanText,
          timestamp: Date.now(),
        }, targetIds);
      } else if (type === 'CLIENT_TRANSFER_PROGRESS') {
        const clientMeta = socketClientMap.get(ws);
        const transfer = transferEngine.activeTransfers.get(payload.id);
        if (transfer) {
          const callerId = clientMeta?.isLocalHost ? config.id : clientMeta?.id;
          const isParty = callerId && (transfer.sender?.id === callerId || transfer.recipient?.id === callerId);
          if (!isParty && !clientMeta?.isLocalHost) return;

          transfer.bytesTransferred = payload.bytesTransferred || transfer.bytesTransferred;
          transfer.totalBytes = payload.totalBytes || transfer.totalBytes;
          transfer.speedBps = payload.speedBps || transfer.speedBps;
          transfer.status = 'transferring';

          const progressData = {
            id: transfer.id,
            senderId: transfer.sender.id,
            recipientId: transfer.recipient.id,
            bytesTransferred: transfer.bytesTransferred,
            totalBytes: transfer.totalBytes,
            speedBps: transfer.speedBps,
            percentage: payload.percentage !== undefined ? payload.percentage : (transfer.totalBytes > 0 ? Math.round((transfer.bytesTransferred / transfer.totalBytes) * 100) : 0),
          };

          const targetIds = [transfer.sender.id, transfer.recipient.id];
          if (transfer.recipient.id === config.id || transfer.recipient.id === 'host') {
            targetIds.push(config.id, 'host');
          }

          // Dispatch progress strictly to recipient and sender
          dispatchEvent('TRANSFER_PROGRESS', progressData, targetIds);
        }
      } else if (type === 'CLIENT_TRANSFER_COMPLETED') {
        const clientMeta = socketClientMap.get(ws);
        const transferId = payload.id || payload.transferId;
        const transfer = transferId ? transferEngine.activeTransfers.get(transferId) : null;
        if (transfer) {
          const callerId = clientMeta?.isLocalHost ? config.id : clientMeta?.id;
          const isParty = callerId && (transfer.sender?.id === callerId || transfer.recipient?.id === callerId);
          if (!isParty && !clientMeta?.isLocalHost) return;
          transferEngine.completeTransfer(transferId);
        }
      } else if (type === 'CANCEL_TRANSFER') {
        const clientMeta = socketClientMap.get(ws);
        const transferId = payload.transferId || payload.id;
        const transfer = transferId ? transferEngine.activeTransfers.get(transferId) : null;
        if (transfer) {
          const callerId = clientMeta?.isLocalHost ? config.id : clientMeta?.id;
          const isParty = callerId && (transfer.sender?.id === callerId || transfer.recipient?.id === callerId || (clientMeta?.isLocalHost && transfer.isHostRecipient));
          if (!isParty) return;
          transferEngine.cancelTransfer(transferId, payload.reason || 'User cancelled');
        }
      } else if (type === 'REMOVE_FILE_FROM_TRANSFER') {
        const clientMeta = socketClientMap.get(ws);
        const transferId = payload.transferId || payload.id;
        const fileName = payload.fileName || payload.name;
        const transfer = transferId ? transferEngine.activeTransfers.get(transferId) : null;
        if (transfer && fileName) {
          const callerId = clientMeta?.isLocalHost ? config.id : clientMeta?.id;
          if (transfer.sender?.id === callerId || (clientMeta?.isLocalHost && transfer.sender?.id === config.id)) {
            transferEngine.removeFileFromTransfer(transferId, fileName);
          }
        }
      } else if (type === 'SET_RADAR') {
        const clientMeta = socketClientMap.get(ws);
        if (clientMeta?.isLocalHost) {
          const active = Boolean(payload.active);
          discovery.setRadarActive(active);
        }
      } else if (type === 'REFRESH_PEERS' || type === 'SCAN_SUBNET') {
        discovery.announce('ANNOUNCE');
        ws.send(
          JSON.stringify({
            type: 'PEERS_UPDATE',
            payload: discovery.getPeersList(),
          })
        );
      }
    } catch (e) {
      console.error('Error handling WebSocket message:', e);
    }
  });

  ws.on('close', () => {
    const clientMeta = socketClientMap.get(ws);
    socketClientMap.delete(ws);

    if (clientMeta?.id && clientMeta.id !== config.id) {
      const hasOtherSockets = Array.from(socketClientMap.values()).some(
        (c) => (c.id && c.id === clientMeta.id) || (c.ip && c.ip === clientMeta.ip)
      );
      if (!hasOtherSockets) {
        discovery.removePeer(clientMeta.id, clientMeta.ip);
        dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
      }
    }

    if (clientMeta?.isLocalHost) {
      updateHostUIStatus();
    }
  });
});

let lastKnownHostIP = getPrimaryLocalIP();
let offlineHostTicks = 0;

// Periodic remote socket liveness monitor & network adapter watcher (every 5s to save mobile battery)
const livenessInterval = setInterval(() => {
  const now = Date.now();
  const hostIP = getPrimaryLocalIP();
  let changed = false;

  // Check if laptop's Wi-Fi / IP changed (e.g. Wi-Fi turned back on)
  if (hostIP !== lastKnownHostIP) {
    console.log(`[FileFly Network] Host IP changed: ${lastKnownHostIP} -> ${hostIP}`);
    lastKnownHostIP = hostIP;

    if (hostIP && hostIP !== '127.0.0.1') {
      mdnsResponder.refreshInterface?.(hostIP);
    }

    const hostInfo = {
      id: config.id,
      name: config.name,
      visible: config.visible,
      os: getDeviceOS(),
      ip: hostIP,
      port: PORT,
      isHost: true,
    };
    dispatchEvent('HOST_UPDATE', hostInfo, null);
    changed = true;
  }

  if (hostIP === '127.0.0.1') {
    offlineHostTicks++;
  } else {
    offlineHostTicks = 0;
  }

  for (const [socket, meta] of socketClientMap.entries()) {
    if (!meta.isLocalHost) {
      // Wait for 2 consecutive offline checks (~10s) before terminating remote sockets on transient Wi-Fi switch
      if (offlineHostTicks >= 2 || (meta.lastSeen && now - meta.lastSeen > 60000)) {
        try {
          socket.terminate();
        } catch (_) {}
        socketClientMap.delete(socket);
        if (meta.id) {
          discovery.removePeer(meta.id, meta.ip);
          changed = true;
        }
      } else if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.ping();
        } catch (_) {}
      }
    }
  }

  if (changed) {
    dispatchEvent('PEERS_UPDATE', discovery.getPeersList(), null);
  }
}, 5000);
livenessInterval.unref?.();

// Start Server
server.listen(PORT, '0.0.0.0', () => {
  const localIP = getPrimaryLocalIP();
  console.log(`\n🚀 [FileFly Server] Running on:`);
  console.log(`   ➜ Local:   http://localhost:${PORT}`);
  console.log(`   ➜ Domain:  http://fly.local:${PORT}`);
  console.log(`   ➜ Network: http://${localIP}:${PORT}\n`);
  discovery.start();
  mdnsResponder.start();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n⚠️ المنفذ ${PORT} مستخدم بالفعل حالياً بواسطة نسخة أخرى من السيرفر.`);
  } else {
    console.error('[Server Error]:', err);
  }
});

// Prevent server from crashing on background network errors
process.on('uncaughtException', (err) => {
  console.error('[FileFly Warning] Uncaught exception (server kept alive):', err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[FileFly Warning] Unhandled rejection (server kept alive):', reason);
});

let isShuttingDown = false;
export function shutdownServer(exitAfter = false) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log('\n[FileFly Server] Shutting down...');
  clearInterval(livenessInterval);
  if (hostUIDisconnectTimer) {
    clearTimeout(hostUIDisconnectTimer);
    hostUIDisconnectTimer = null;
  }
  discovery.stop();
  mdnsResponder.stop();
  transferEngine.stop?.();
  try {
    for (const ws of socketClientMap.keys()) {
      try { ws.close(); } catch (_) {}
    }
    wss.close();
  } catch (_) {}
  server.close(() => {
    if (exitAfter) process.exit(0);
  });
  if (exitAfter) {
    setTimeout(() => process.exit(0), 1500).unref?.();
  }
}

globalThis.__fileflyShutdown = () => shutdownServer(false);

// Graceful shutdown only when explicitly terminated (Ctrl+C)
process.on('SIGINT', () => shutdownServer(true));
process.on('SIGTERM', () => shutdownServer(true));
