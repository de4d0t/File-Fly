import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { ZipArchive } from 'archiver';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { spawn } from 'child_process';
import os from 'os';
import crypto from 'crypto';
import {
  getPrimaryLocalIP,
  getLocalIPAddresses,
  getDeviceOS,
  saveDeviceConfig,
} from './networkUtils.js';

export function createRouter(config, discovery, transferEngine, serverPort, verifyRemoteClient = null) {
  const router = express.Router();
  const isWin = process.platform === 'win32';
  const normCmp = (p) => {
    const r = path.resolve(String(p || ''));
    return isWin ? r.toLowerCase() : r;
  };

  const getRequestIP = (req) => (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');

  const isLocalHostRequest = (req) => {
    const rawAddr = getRequestIP(req);
    const localAddrs = new Set([
      '127.0.0.1',
      '::1',
      'localhost',
      ...getLocalIPAddresses().map((a) => a.address),
    ]);
    return localAddrs.has(rawAddr);
  };

  const isPathInsideDir = (targetPath, baseDir) => {
    if (!targetPath || !baseDir) return false;
    const resolvedTarget = normCmp(targetPath);
    const resolvedBase = normCmp(baseDir);
    const sep = path.sep;
    return resolvedTarget.startsWith(resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep);
  };

  /**
   * Authorization helpers verifying that the HTTP caller is a legitimate party
   * (sender or recipient) of the specified transfer session.
   */
  const isSenderOfTransfer = (req, transfer) => {
    if (!transfer) return false;
    const isHost = isLocalHostRequest(req);
    if (isHost && (transfer.sender?.id === config.id || transfer.senderIsHost)) return true;
    const reqIP = getRequestIP(req);
    if (transfer.senderRequestIP && reqIP && transfer.senderRequestIP === reqIP) return true;
    if (transfer.sender?.ip && reqIP && transfer.sender.ip === reqIP) return true;
    if (transfer.sender?.id && typeof verifyRemoteClient === 'function' && verifyRemoteClient(transfer.sender.id, reqIP)) {
      return true;
    }
    return false;
  };

  const isRecipientOfTransfer = (req, transfer) => {
    if (!transfer) return false;
    const isHost = isLocalHostRequest(req);
    if (
      isHost &&
      (transfer.isHostRecipient || transfer.recipient?.id === config.id || transfer.recipient?.id === 'host')
    ) {
      return true;
    }
    const reqIP = getRequestIP(req);
    if (transfer.recipient?.ip && reqIP && transfer.recipient.ip === reqIP) return true;
    if (transfer.recipient?.id && typeof verifyRemoteClient === 'function' && verifyRemoteClient(transfer.recipient.id, reqIP)) {
      return true;
    }
    return false;
  };

  const isPartyToTransfer = (req, transfer) => isSenderOfTransfer(req, transfer) || isRecipientOfTransfer(req, transfer);

  const isPartyToHistoryItem = (req, historyItem) => {
    if (!historyItem) return false;
    const isHost = isLocalHostRequest(req);
    if (isHost) {
      return (
        historyItem.senderId === config.id ||
        historyItem.recipientId === config.id ||
        historyItem.recipientId === 'host'
      );
    }
    const reqIP = getRequestIP(req);
    if (typeof verifyRemoteClient === 'function') {
      if (historyItem.senderId && verifyRemoteClient(historyItem.senderId, reqIP)) return true;
      if (historyItem.recipientId && verifyRemoteClient(historyItem.recipientId, reqIP)) return true;
    }
    return false;
  };

  /**
   * Strictly validates that candidatePath belongs to a legitimate FileFly transfer or recorded history item,
   * preventing arbitrary file reads from the host's Downloads directory.
   */
  const isAllowedTransferPath = (candidatePath) => {
    if (!candidatePath || typeof candidatePath !== 'string') return false;
    try {
      const resolved = path.resolve(candidatePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;

      const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
      const transitBaseDir = path.join(os.tmpdir(), 'filefly_transit');

      if (isPathInsideDir(resolved, transitBaseDir)) {
        return true;
      }

      const targetCmp = normCmp(resolved);
      for (const t of transferEngine.activeTransfers.values()) {
        if (t?.savedPath && normCmp(t.savedPath) === targetCmp) return true;
        if (Array.isArray(t?.files) && t.files.some((f) => f?.savedPath && normCmp(f.savedPath) === targetCmp)) {
          return true;
        }
      }
      for (const h of transferEngine.getHistory(false)) {
        if (h?.savedPath && normCmp(h.savedPath) === targetCmp) return true;
        if (Array.isArray(h?.files) && h.files.some((f) => f?.savedPath && normCmp(f.savedPath) === targetCmp)) {
          return true;
        }
        if (h?.firstFileName) {
          const base = path.basename(String(h.firstFileName));
          if (base && base !== '.' && base !== '..') {
            if (normCmp(path.join(defaultDir, base)) === targetCmp) return true;
            if (normCmp(path.join(defaultDir, 'FileFly', base)) === targetCmp) return true;
          }
        }
      }
    } catch (_) {}
    return false;
  };

  const buildContentDisposition = (dispositionType, rawFileName) => {
    const clean = String(rawFileName || 'download').replace(/[\r\n\0]/g, '').trim() || 'download';
    const ext = path.extname(clean).replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, '');
    const baseAscii = path
      .basename(clean, path.extname(clean))
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\]/g, '_')
      .trim() || 'file';
    const asciiFallback = `${baseAscii}${ext}`;
    const encodedUTF8 = encodeURIComponent(clean)
      .replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      .replace(/\*/g, '%2A');
    return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUTF8}`;
  };

  // Temporary storage for incoming chunk streams
  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const transferId = req.query?.transferId || req.headers['x-transfer-id'] || req.body?.transferId;
        const targetDir = transferEngine.getTransferDir(transferId);
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        cb(null, targetDir);
      },
      filename: (req, file, cb) => {
        const transferId = req.query?.transferId || req.headers['x-transfer-id'] || req.body?.transferId;
        const targetDir = transferEngine.getTransferDir(transferId);
        const cleanName = file.originalname;
        const safeName = transferEngine.getSafeFilePath(
          targetDir,
          cleanName
        );
        transferEngine.registerTempFile(transferId, safeName);
        cb(null, path.relative(targetDir, safeName));
      },
    }),
    preservePath: true,
    defParamCharset: 'utf8',
    limits: { fileSize: 1024 * 1024 * 1024 * 100 }, // 100GB limit
  });

  /**
   * Health Probe endpoint for auto-reconnect & discovery
   */
  router.get('/health', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const isHost = isLocalHostRequest(req);
    res.json({
      status: 'ok',
      id: config.id,
      name: config.name,
      primaryIP: getPrimaryLocalIP(),
      port: serverPort,
      isHost,
      timestamp: Date.now(),
    });
  });

  /**
   * Device Information & Status
   */
  router.get('/info', (req, res) => {
    const isHost = isLocalHostRequest(req);
    res.json({
      id: config.id,
      name: config.name,
      visible: config.visible,
      os: getDeviceOS(),
      primaryIP: getPrimaryLocalIP(),
      allIPs: isHost ? getLocalIPAddresses() : undefined,
      port: serverPort,
      downloadsDir: isHost ? config.downloadsDir : undefined,
    });
  });

  /**
   * QR Code Generation Endpoint
   */
  router.get('/qr', async (req, res) => {
    try {
      const primaryIP = getPrimaryLocalIP();
      const targetUrl = `http://${primaryIP}:${serverPort}`;
      const qrDataUrl = await QRCode.toDataURL(targetUrl, {
        margin: 2,
        width: 280,
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });
      res.json({
        url: targetUrl,
        qrDataUrl,
        port: serverPort,
      });
    } catch (e) {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  /**
   * Toggle or Set Visibility (Host only)
   */
  router.post('/visibility', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Host access only' });
    }
    const { visible } = req.body;
    const newVisibility = visible !== undefined ? Boolean(visible) : !config.visible;
    discovery.setVisibility(newVisibility);
    saveDeviceConfig(config);

    res.json({
      success: true,
      visible: config.visible,
      message: config.visible ? 'الجهاز الآن مكشوف على الشبكة' : 'الجهاز الآن في وضع التخفي (مخفي)',
    });
  });

  /**
   * Rename Device (Host only)
   */
  router.post('/device-name', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Host access only' });
    }
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    discovery.setName(name.trim());
    saveDeviceConfig(config);

    res.json({
      success: true,
      name: config.name,
    });
  });

  /**
   * Update Custom Downloads Directory (Host only)
   */
  router.post('/downloads-dir', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Host access only' });
    }
    const { downloadsDir } = req.body || {};
    if (!downloadsDir || typeof downloadsDir !== 'string' || !downloadsDir.trim()) {
      return res.status(400).json({ error: 'Valid directory path is required' });
    }
    try {
      const resolved = path.resolve(downloadsDir.trim());
      if (!fs.existsSync(resolved)) {
        fs.mkdirSync(resolved, { recursive: true });
      }
      fs.accessSync(resolved, fs.constants.W_OK);
      config.downloadsDir = resolved;
      saveDeviceConfig(config);
      transferEngine.notifyUI('DEVICE_UPDATE', { downloadsDir: resolved }, [config.id, 'host']);
      return res.json({ success: true, downloadsDir: resolved });
    } catch (err) {
      return res.status(400).json({ error: 'لا يمكن الكتابة في المجلد المحدد: ' + (err.message || '') });
    }
  });

  /**
   * Instant Clipboard / Text Share Endpoint (for cross-peer & desktop-to-desktop sharing)
   */
  router.post('/clipboard/send', (req, res) => {
    const { id, sender, recipient, text } = req.body || {};
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!sender || !recipient || !cleanText) {
      return res.status(400).json({ error: 'Sender, recipient, and non-empty text are required' });
    }
    if (cleanText.length > 100000) {
      return res.status(413).json({ error: 'النص طويل جداً (الحد الأقصى 100 كيلوبايت)' });
    }

    const isTargetingHost = recipient.id === config.id || !recipient.id || recipient.id === 'host';
    const targetIds = isTargetingHost ? [config.id, 'host'] : [recipient.id];

    const clipPayload = {
      id: id || crypto.randomUUID(),
      sender: {
        id: sender.id,
        name: sender.name || 'جهاز متصل',
        os: sender.os || 'browser',
        ip: sender.ip || getRequestIP(req),
      },
      recipient: {
        id: recipient.id,
        name: recipient.name || config.name,
      },
      text: cleanText,
      timestamp: Date.now(),
    };

    transferEngine.notifyUI('CLIPBOARD_SHARE', clipPayload, targetIds);
    res.json({ success: true, id: clipPayload.id });
  });

  /**
   * Get Active Discovered Peers
   */
  router.get('/peers', (req, res) => {
    res.json({
      peers: discovery.getPeersList(),
      myId: config.id,
    });
  });

  /**
   * Trigger Peer Announcement & Refresh
   */
  router.post('/peers/scan', async (req, res) => {
    discovery.announce('ANNOUNCE');
    res.json({
      success: true,
      peers: discovery.getPeersList(),
    });
  });

  /**
   * Register a Mobile Web Client (Direct Peer Handshake)
   */
  router.post('/peers/register', (req, res) => {
    const { id, name, os: clientOS } = req.body || {};
    const clientIP = getRequestIP(req);
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 64) : '';

    if (id && id !== config.id && cleanName) {
      discovery.addOrUpdatePeer({
        id,
        name: cleanName,
        ip: clientIP,
        port: serverPort,
        os: clientOS || 'mobile',
        visible: true,
      });
    }

    res.json({
      success: true,
      registeredPeer: { id, name: cleanName, ip: clientIP },
      host: {
        id: config.id,
        name: config.name,
        os: getDeviceOS(),
      },
    });
  });

  /**
   * Request File Transfer
   */
  router.post('/transfer/request', (req, res) => {
    const { sender, recipient, files, batch } = req.body || {};

    if (!sender || !recipient || !files || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Sender, recipient, and files array are required' });
    }

    const reqIP = getRequestIP(req);
    const senderIsHost = isLocalHostRequest(req);
    const enrichedSender = {
      ...sender,
      ip: senderIsHost ? (sender.ip || getPrimaryLocalIP()) : reqIP,
      requestIP: reqIP,
      isHost: senderIsHost,
    };
    const transfer = transferEngine.createTransferRequest(enrichedSender, recipient, files, batch);
    res.json({
      success: true,
      transferId: transfer.id,
      status: transfer.status,
    });
  });

  /**
   * Query status of a transfer request (for sender polling)
   */
  router.get('/transfer/status/:transferId', (req, res) => {
    const transfer = transferEngine.getTransfer(req.params.transferId);
    if (!transfer) {
      return res.status(404).json({ error: 'Transfer session not found or expired' });
    }
    if (!isPartyToTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Not a participant of this transfer' });
    }
    res.json({
      id: transfer.id,
      status: transfer.status,
      bytesTransferred: transfer.bytesTransferred,
      totalBytes: transfer.totalBytes,
      speedBps: transfer.speedBps,
      savedPath: isLocalHostRequest(req) && transfer.isHostRecipient ? (transfer.savedPath || transfer.files?.[0]?.savedPath || null) : null,
      acceptedFileNames: transfer.acceptedFileNames || null,
    });
  });

  /**
   * Receiver responds to transfer request (Accept / Decline)
   */
  router.post('/transfer/respond', (req, res) => {
    const { transferId, decision, responderId, acceptedFileNames } = req.body || {};
    if (!transferId || !decision) {
      return res.status(400).json({ error: 'transferId and decision (accept/decline) are required' });
    }

    const transfer = transferEngine.getTransfer(transferId);
    if (!transfer) {
      return res.status(404).json({ error: 'Transfer not found' });
    }
    if (!isRecipientOfTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Only the recipient can respond to this transfer' });
    }

    const result = transferEngine.respondToTransfer(transferId, decision, responderId, acceptedFileNames);
    res.json(result);
  });

  /**
   * Cancel transfer (sender or receiver cancels before or during transfer)
   */
  router.post('/transfer/cancel', (req, res) => {
    const { transferId, reason } = req.body || {};
    if (!transferId) {
      return res.status(400).json({ error: 'transferId is required' });
    }
    const transfer = transferEngine.getTransfer(transferId);
    if (!transfer) {
      return res.json({ success: true, message: 'Transfer already ended' });
    }
    if (!isPartyToTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Not a participant of this transfer' });
    }
    transferEngine.cancelTransfer(transferId, reason || 'User cancelled');
    res.json({ success: true, message: 'Transfer cancelled' });
  });

  /**
   * Remove single file from transfer before or during request
   */
  router.post('/transfer/remove-file', (req, res) => {
    const { transferId, fileName } = req.body || {};
    if (!transferId || !fileName) {
      return res.status(400).json({ error: 'transferId and fileName are required' });
    }
    const transfer = transferEngine.getTransfer(transferId);
    if (!transfer) {
      return res.status(404).json({ error: 'Transfer not found' });
    }
    if (!isSenderOfTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Only the sender can modify files in this transfer' });
    }
    const result = transferEngine.removeFileFromTransfer(transferId, fileName);
    res.json(result);
  });

  /**
   * High-Speed Upload Endpoint with real-time stream chunk progress tracking
   */
  router.post(
    '/transfer/upload',
    (req, res, next) => {
      const transferId = req.query.transferId || req.headers['x-transfer-id'];
      const transfer = transferId ? transferEngine.getTransfer(transferId) : null;
      if (!transfer || !['accepted', 'transferring'].includes(transfer.status)) {
        return res.status(403).json({ error: 'Transfer session is not approved or has been cancelled' });
      }
      if (!isSenderOfTransfer(req, transfer)) {
        return res.status(403).json({ error: 'Forbidden: Only the transfer sender can upload files' });
      }
      req.on('data', (chunk) => {
        transferEngine.updateProgress(transferId, 0, chunk.length);
      });
      req.on('aborted', () => {
        const current = transferEngine.getTransfer(transferId);
        if (current && current.status !== 'completed') {
          transferEngine.cleanupIncompleteFiles(current);
        }
      });
      next();
    },
    upload.array('files'),
    (req, res) => {
      const transferId = req.body?.transferId || req.query?.transferId || req.headers['x-transfer-id'];
      const uploadedFiles = req.files || [];

      const transfer = transferEngine.getTransfer(transferId);
      if (!transfer || transfer.status === 'cancelled' || transfer.status === 'declined') {
        uploadedFiles.forEach((f) => {
          try {
            if (f?.path && fs.existsSync(f.path)) fs.unlinkSync(f.path);
          } catch (_) {}
        });
        return res.status(404).json({ error: 'Transfer session cancelled or not found' });
      }

      // Process completed files matching by relativePath/name first, fallback to index
      uploadedFiles.forEach((f, idx) => {
        transferEngine.completeFile(transferId, idx, f.path, f.originalname);
      });

      res.json({
        success: true,
        uploadedCount: uploadedFiles.length,
        files: uploadedFiles.map((f) => ({ name: f.originalname, size: f.size })),
      });
    }
  );

  /**
   * Stream File Upload (Chunked Stream for ultimate throughput)
   */
  router.post('/transfer/stream/:transferId/:fileIndex', (req, res) => {
    const { transferId, fileIndex } = req.params;
    let originalFileName = `file_${fileIndex}`;
    try {
      originalFileName = req.headers['x-file-name']
        ? decodeURIComponent(req.headers['x-file-name'])
        : `file_${fileIndex}`;
    } catch (e) {
      originalFileName = req.headers['x-file-name'] || `file_${fileIndex}`;
    }
    const transfer = transferEngine.getTransfer(transferId);

    if (!transfer) {
      return res.status(404).json({ error: 'Transfer session not found' });
    }
    if (!['accepted', 'transferring'].includes(transfer.status)) {
      return res.status(403).json({ error: 'Transfer session is not approved' });
    }
    if (!isSenderOfTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Only the transfer sender can stream files' });
    }

    const targetDir = transferEngine.getTransferDir(transferId);
    const targetPath = transferEngine.getSafeFilePath(targetDir, originalFileName);
    transferEngine.registerTempFile(transferId, targetPath);
    const writeStream = fs.createWriteStream(targetPath);

    let streamFinished = false;

    req.on('data', (chunk) => {
      transferEngine.updateProgress(transferId, Number(fileIndex), chunk.length);
    });

    req.on('aborted', () => {
      if (!streamFinished) {
        try { writeStream.destroy(); } catch (_) {}
        try {
          if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
        } catch (_) {}
      }
    });

    req.pipe(writeStream);

    writeStream.on('finish', () => {
      streamFinished = true;
      const liveTransfer = transferEngine.getTransfer(transferId);
      if (!liveTransfer || liveTransfer.status === 'cancelled') {
        try {
          if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
        } catch (_) {}
        if (!res.headersSent) return res.status(499).json({ error: 'Transfer cancelled' });
        return;
      }
      transferEngine.completeFile(transferId, Number(fileIndex), targetPath);
      res.json({ success: true, savedPath: targetPath });
    });

    writeStream.on('error', (err) => {
      console.error('File stream error:', err);
      try {
        if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      } catch (_) {}
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
  });

  /**
   * Resolves a verified file path strictly belonging to a known transferId or host history item
   */
  const resolveVerifiedTransferFile = (req, transferId, fileIndex) => {
    const isHost = isLocalHostRequest(req);
    const idx = Number(fileIndex) || 0;
    const transfer = transferEngine.getTransfer(transferId);
    const historyItem = transferEngine.getHistory(false).find((h) => h.id === transferId);

    // Remote clients MUST reference an existing transfer or history item
    if (!isHost && !transfer && !historyItem) {
      return null;
    }

    // Do not serve unapproved/cancelled transfers
    if (transfer && ['pending', 'declined', 'cancelled'].includes(transfer.status)) {
      return null;
    }

    // Strict participant verification: only sender or recipient can read transfer files
    if (transfer && !isPartyToTransfer(req, transfer)) {
      return null;
    }
    if (!transfer && historyItem && !isPartyToHistoryItem(req, historyItem)) {
      return null;
    }

    // Host cannot read private peer-to-peer transit transfers
    if (isHost && transfer?.isTransit && transfer.sender?.id !== config.id && transfer.recipient?.id !== config.id) {
      return null;
    }

    const targetFile = transfer?.files?.[idx];
    let filePath = targetFile?.savedPath || (idx === 0 ? historyItem?.savedPath : null);
    let fileName = targetFile?.name || historyItem?.firstFileName;

    // Host-only fallback: query filePath strictly validated against recorded transfers/history
    if (isHost && (!filePath || !fs.existsSync(filePath)) && req.query?.filePath) {
      if (isAllowedTransferPath(req.query.filePath)) {
        filePath = path.resolve(req.query.filePath);
      }
    }

    // Fallback: check known file name from transfer/history (or host query) inside downloadsDir
    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
    if (!filePath || !fs.existsSync(filePath)) {
      const rawCandidate = fileName || (isHost ? req.query?.fileName : null);
      const candidateName = rawCandidate ? path.basename(String(rawCandidate)) : null;
      if (candidateName && candidateName !== '.' && candidateName !== '..') {
        const candidate1 = path.join(defaultDir, candidateName);
        const candidate2 = path.join(defaultDir, 'FileFly', candidateName);
        if (isAllowedTransferPath(candidate1)) {
          filePath = candidate1;
        } else if (isAllowedTransferPath(candidate2)) {
          filePath = candidate2;
        }
      }
    }

    // Fallback: check transit directory ONLY when transferId is a valid active transfer
    if ((!filePath || !fs.existsSync(filePath)) && transfer) {
      try {
        const transitDir = transferEngine.getTransferDir(transferId);
        if (fs.existsSync(transitDir)) {
          const transitFiles = fs.readdirSync(transitDir);
          if (transitFiles.length > 0) {
            const candidateName = fileName ? path.basename(String(fileName)) : null;
            const matched = candidateName ? transitFiles.find((f) => f === candidateName) : transitFiles[idx] || transitFiles[0];
            if (matched) {
              const fullTransitPath = path.join(transitDir, matched);
              if (isAllowedTransferPath(fullTransitPath)) {
                filePath = fullTransitPath;
              }
            }
          }
        }
      } catch (_) {}
    }

    if (filePath && isAllowedTransferPath(filePath)) {
      return {
        filePath: path.resolve(filePath),
        fileName: fileName || (isHost ? req.query?.fileName : null) || path.basename(filePath),
      };
    }
    return null;
  };

  /**
   * View / Stream a file directly in browser (for videos, audio, images, PDFs)
   */
  router.get('/transfer/view/:transferId/:fileIndex', (req, res) => {
    const { transferId, fileIndex } = req.params;
    const resolved = resolveVerifiedTransferFile(req, transferId, fileIndex);

    if (resolved) {
      res.setHeader('Content-Disposition', buildContentDisposition('inline', path.basename(resolved.filePath)));
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.sendFile(resolved.filePath);
    }

    res.status(404).json({ error: 'File on disk not found' });
  });

  /**
   * Download a completed transfer file (for web/mobile clients)
   */
  router.get('/transfer/download/:transferId/:fileIndex', (req, res) => {
    const { transferId, fileIndex } = req.params;
    const resolved = resolveVerifiedTransferFile(req, transferId, fileIndex);

    if (resolved) {
      res.setHeader('Content-Disposition', buildContentDisposition('attachment', resolved.fileName));
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

      res.sendFile(resolved.filePath, (err) => {
        if (!err && transferEngine.isTransitTransfer(transferId)) {
          transferEngine.markTransitFileDownloaded(transferId, fileIndex);
        }
      });
      return;
    }

    res.status(404).json({ error: 'File not found or transfer session expired' });
  });

  /**
   * Download all files in a transfer bundled as a single ZIP archive (for mobile/multi-file)
   */
  router.get('/transfer/download-zip/:transferId', (req, res) => {
    const { transferId } = req.params;
    const transfer = transferEngine.getTransfer(transferId);
    if (!transfer || ['pending', 'declined', 'cancelled'].includes(transfer.status)) {
      return res.status(404).json({ error: 'No files found or transfer session expired' });
    }
    if (!isPartyToTransfer(req, transfer)) {
      return res.status(403).json({ error: 'Forbidden: Not a participant of this transfer' });
    }
    const isHost = isLocalHostRequest(req);
    if (isHost && transfer.isTransit && transfer.sender?.id !== config.id && transfer.recipient?.id !== config.id) {
      return res.status(403).json({ error: 'Forbidden: Private peer-to-peer transfer' });
    }

    const files = transfer.files || [];
    const validFiles = files.filter((f) => f.savedPath && isAllowedTransferPath(f.savedPath));
    if (!validFiles.length) {
      return res.status(404).json({ error: 'No files found or transfer session expired' });
    }

    const zipFileName = `FileFly_${validFiles.length}_files.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFileName}"; filename*=UTF-8''${encodeURIComponent(zipFileName)}`);

    const archive = new ZipArchive({ zlib: { level: 5 } });
    archive.on('error', (err) => {
      console.error('Archive error:', err);
      if (!res.headersSent) res.status(500).send({ error: err.message });
    });

    res.on('finish', () => {
      if (transferEngine.isTransitTransfer(transferId)) {
        setTimeout(() => {
          transferEngine.cleanupTransitFiles(transferId);
        }, 2000);
      }
    });

    archive.pipe(res);

    for (const f of validFiles) {
      archive.file(f.savedPath, { name: f.name || path.basename(f.savedPath) });
    }

    archive.finalize();
  });

  /**
   * Transfer History (Single-pass directory snapshot & strict per-device isolation)
   */
  router.get('/history', (req, res) => {
    const clientId = req.query?.clientId;
    const isHost = isLocalHostRequest(req);
    const reqIP = getRequestIP(req);

    let enrichedHistory = [];
    if (isHost) {
      // Strict privacy: host ONLY sees transfers where host was an involved party (sender or recipient)
      enrichedHistory = transferEngine.getHistoryForParty(config.id, true, true);
    } else if (clientId) {
      // Verify remote clientId matches an active socket/peer from this IP when verifier is available
      const isVerified = typeof verifyRemoteClient === 'function'
        ? verifyRemoteClient(clientId, reqIP)
        : true;
      if (isVerified) {
        enrichedHistory = transferEngine.getHistoryForParty(clientId, false, true);
      }
    }

    res.json({
      history: enrichedHistory,
      downloadsDir: isHost ? config.downloadsDir : null,
    });
  });

  router.post('/history/clear', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Remote clients manage their own private local history' });
    }
    transferEngine.clearHistory();
    transferEngine.notifyUI('HISTORY_CLEARED', {}, [config.id, 'host']);
    res.json({ success: true });
  });

  router.post('/history/delete/:id', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Remote clients manage their own private local history' });
    }
    const { id } = req.params;
    if (id) {
      transferEngine.deleteHistoryItem(id);
      transferEngine.notifyUI('HISTORY_ITEM_DELETED', { id }, [config.id, 'host']);
    }
    res.json({ success: true, id });
  });

  /**
   * Direct download for FileFly Desktop Application (if available) or redirect to PWA
   */
  router.get('/download-app/windows', (req, res) => {
    const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const searchDirs = [
      path.join(process.cwd(), 'dist-app'),
      path.resolve('dist-app'),
      path.join(rootDir, 'dist-app'),
      path.join(process.cwd(), 'release'),
      path.resolve('release'),
      path.join(rootDir, 'release'),
    ];

    for (const dir of searchDirs) {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir);
        const zipFile = files.find((f) => f.toLowerCase().endsWith('.zip'));
        const portableFile = files.find((f) => (f.toLowerCase().includes('portable') || !f.toLowerCase().includes('setup')) && f.toLowerCase().endsWith('.exe') && !f.includes('.blockmap'));
        const fallbackExe = files.find((f) => f.toLowerCase().endsWith('.exe') && !f.includes('.blockmap'));
        const targetFile = zipFile || portableFile || fallbackExe;

        if (targetFile) {
          return res.download(path.join(dir, targetFile), targetFile);
        }
      }
    }

    // Redirect to home with PWA install indicator
    res.redirect('/?install=pwa');
  });

  /**
   * Open / Launch / Play Received File in Default OS Application (Host only)
   */
  router.post('/open-file', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Host access only' });
    }

    const { transferId, filePath, fileName } = req.body || {};
    let targetPath = null;

    if (transferId) {
      const transfer = transferEngine.getTransfer(transferId);
      if (transfer?.isTransit) {
        return res.status(403).json({ error: 'Access denied: Private peer-to-peer transfer' });
      }
      targetPath = transfer?.files?.[0]?.savedPath || null;
      if (!targetPath) {
        const historyItem = transferEngine.getHistory().find((h) => h.id === transferId);
        targetPath = historyItem?.savedPath || null;
      }
    }

    if (!targetPath && filePath && isAllowedTransferPath(filePath)) {
      targetPath = path.resolve(filePath);
    }

    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
    const safeFileName = fileName ? path.basename(String(fileName)) : null;

    if ((!targetPath || !fs.existsSync(targetPath)) && safeFileName && safeFileName !== '.' && safeFileName !== '..') {
      const candidate1 = path.join(defaultDir, safeFileName);
      const candidate2 = path.join(defaultDir, 'FileFly', safeFileName);
      if (isAllowedTransferPath(candidate1)) {
        targetPath = candidate1;
      } else if (isAllowedTransferPath(candidate2)) {
        targetPath = candidate2;
      }
    }

    if (!targetPath || !isAllowedTransferPath(targetPath)) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    try {
      const osType = getDeviceOS();
      const norm = path.resolve(targetPath);

      if (osType === 'windows') {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -LiteralPath $env:FF_TARGET'],
          { env: { ...process.env, FF_TARGET: norm }, detached: true, stdio: 'ignore', windowsHide: true }
        );
        child.on('error', () => {});
        child.unref();
      } else if (osType === 'mac') {
        const child = spawn('open', [norm], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
      } else if (osType === 'linux') {
        const child = spawn('xdg-open', [norm], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
      }

      res.json({ success: true, opened: norm });
    } catch (err) {
      console.error('[OpenFile Error]:', err);
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * Open the folder containing the file in OS File Explorer (Host only)
   */
  router.post('/open-folder', (req, res) => {
    if (!isLocalHostRequest(req)) {
      return res.status(403).json({ error: 'Forbidden: Host access only' });
    }

    const { transferId, filePath, fileName } = req.body || {};
    let targetPath = null;

    if (transferId) {
      const transfer = transferEngine.getTransfer(transferId);
      if (transfer?.isTransit) {
        return res.status(403).json({ error: 'Access denied: Private peer-to-peer transfer' });
      }
      targetPath = transfer?.files?.[0]?.savedPath || null;
      if (!targetPath) {
        const historyItem = transferEngine.getHistory().find((h) => h.id === transferId);
        targetPath = historyItem?.savedPath || null;
      }
    }

    if (!targetPath && filePath && isAllowedTransferPath(filePath)) {
      targetPath = path.resolve(filePath);
    }

    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
    const safeFileName = fileName ? path.basename(String(fileName)) : null;

    if ((!targetPath || !fs.existsSync(targetPath)) && safeFileName && safeFileName !== '.' && safeFileName !== '..') {
      const candidate1 = path.join(defaultDir, safeFileName);
      const candidate2 = path.join(defaultDir, 'FileFly', safeFileName);
      if (isAllowedTransferPath(candidate1)) {
        targetPath = candidate1;
      } else if (isAllowedTransferPath(candidate2)) {
        targetPath = candidate2;
      }
    }

    let folderPath = path.resolve(defaultDir);
    let fileExists = false;

    // Allow explicitly opening the configured downloads directory directly
    if (filePath && normCmp(filePath) === normCmp(defaultDir) && fs.existsSync(folderPath)) {
      fileExists = false;
    } else if (targetPath && isAllowedTransferPath(targetPath)) {
      fileExists = true;
      targetPath = path.resolve(targetPath);
      folderPath = path.dirname(targetPath);
    }

    try {
      const osType = getDeviceOS();
      if (osType === 'windows') {
        const args = fileExists && targetPath ? [`/select,${targetPath}`] : [folderPath];
        const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
      } else if (osType === 'mac') {
        const args = fileExists && targetPath ? ['-R', targetPath] : [folderPath];
        const child = spawn('open', args, { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
      } else if (osType === 'linux') {
        const child = spawn('xdg-open', [folderPath], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
      }

      res.json({ success: true, folder: folderPath, selectedFile: fileExists ? targetPath : null });
    } catch (err) {
      console.error('[OpenFolder Error]:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Clean JSON error handler for multer / upload / body-parser errors
  router.use((err, req, res, _next) => {
    if (!err) return;
    console.error('[FileFly API Error]:', err?.message || err);
    if (res.headersSent) return;
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'حجم الملف يتجاوز الحد المسموح به' });
    }
    if (err.code === 'ENOSPC') {
      return res.status(507).json({ error: 'لا توجد مساحة تخزين كافية على القرص' });
    }
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ error: err.message || 'حدث خطأ داخلي في السيرفر' });
  });

  return router;
}
