import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { ZipArchive } from 'archiver';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { spawn } from 'child_process';
import os from 'os';
import {
  getPrimaryLocalIP,
  getLocalIPAddresses,
  getDeviceOS,
  saveDeviceConfig,
} from './networkUtils.js';

export function createRouter(config, discovery, transferEngine, serverPort) {
  const router = express.Router();
  const isWin = process.platform === 'win32';
  const normCmp = (p) => {
    const r = path.resolve(String(p || ''));
    return isWin ? r.toLowerCase() : r;
  };

  const isLocalHostRequest = (req) => {
    const rawAddr = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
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

  const isAllowedTransferPath = (candidatePath) => {
    if (!candidatePath || typeof candidatePath !== 'string') return false;
    try {
      const resolved = path.resolve(candidatePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;

      const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
      const transitBaseDir = path.join(os.tmpdir(), 'filefly_transit');

      if (isPathInsideDir(resolved, defaultDir) || isPathInsideDir(resolved, transitBaseDir)) {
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
        let cleanName = file.originalname;
        try {
          cleanName = Buffer.from(file.originalname, 'latin1').toString('utf8');
        } catch (e) {}
        const safeName = transferEngine.getSafeFilePath(
          targetDir,
          cleanName
        );
        cb(null, path.basename(safeName));
      },
    }),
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
    res.json({
      id: config.id,
      name: config.name,
      visible: config.visible,
      os: getDeviceOS(),
      primaryIP: getPrimaryLocalIP(),
      allIPs: getLocalIPAddresses(),
      port: serverPort,
      downloadsDir: config.downloadsDir,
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
    const { id, name, os: clientOS } = req.body;
    const clientIP = req.ip?.replace(/^::ffff:/, '') || req.socket.remoteAddress;

    if (id && name) {
      discovery.addOrUpdatePeer({
        id,
        name,
        ip: clientIP,
        port: serverPort,
        os: clientOS || 'mobile',
        visible: true,
      });
    }

    res.json({
      success: true,
      registeredPeer: { id, name, ip: clientIP },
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
    const { sender, recipient, files, batch } = req.body;

    if (!sender || !recipient || !files || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Sender, recipient, and files array are required' });
    }

    const transfer = transferEngine.createTransferRequest(sender, recipient, files, batch);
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
    res.json({
      id: transfer.id,
      status: transfer.status,
      bytesTransferred: transfer.bytesTransferred,
      totalBytes: transfer.totalBytes,
      speedBps: transfer.speedBps,
      savedPath: transfer.savedPath || transfer.files?.[0]?.savedPath || null,
      acceptedFileNames: transfer.acceptedFileNames || null,
    });
  });

  /**
   * Receiver responds to transfer request (Accept / Decline)
   */
  router.post('/transfer/respond', (req, res) => {
    const { transferId, decision, responderId, acceptedFileNames } = req.body;
    if (!transferId || !decision) {
      return res.status(400).json({ error: 'transferId and decision (accept/decline) are required' });
    }

    const result = transferEngine.respondToTransfer(transferId, decision, responderId, acceptedFileNames);
    res.json(result);
  });

  /**
   * Cancel transfer (sender or receiver cancels before or during transfer)
   */
  router.post('/transfer/cancel', (req, res) => {
    const { transferId, reason } = req.body;
    if (!transferId) {
      return res.status(400).json({ error: 'transferId is required' });
    }
    transferEngine.cancelTransfer(transferId, reason || 'User cancelled');
    res.json({ success: true, message: 'Transfer cancelled' });
  });

  /**
   * Remove single file from transfer before or during request
   */
  router.post('/transfer/remove-file', (req, res) => {
    const { transferId, fileName } = req.body;
    if (!transferId || !fileName) {
      return res.status(400).json({ error: 'transferId and fileName are required' });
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
      if (transferId) {
        req.on('data', (chunk) => {
          transferEngine.updateProgress(transferId, 0, chunk.length);
        });
      }
      next();
    },
    upload.array('files'),
    (req, res) => {
      const transferId = req.body?.transferId || req.query?.transferId || req.headers['x-transfer-id'];
      const uploadedFiles = req.files || [];

      const transfer = transferEngine.getTransfer(transferId);
      if (!transfer) {
        return res.status(404).json({ error: 'Transfer session not found' });
      }

      // Process completed files
      uploadedFiles.forEach((f, idx) => {
        transferEngine.completeFile(transferId, idx, f.path);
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

    const targetDir = transferEngine.getTransferDir(transferId);
    const targetPath = transferEngine.getSafeFilePath(targetDir, originalFileName);
    const writeStream = fs.createWriteStream(targetPath);

    req.on('data', (chunk) => {
      transferEngine.updateProgress(transferId, Number(fileIndex), chunk.length);
    });

    req.pipe(writeStream);

    writeStream.on('finish', () => {
      transferEngine.completeFile(transferId, Number(fileIndex), targetPath);
      res.json({ success: true, savedPath: targetPath });
    });

    writeStream.on('error', (err) => {
      console.error('File stream error:', err);
      res.status(500).json({ error: err.message });
    });
  });

  /**
   * View / Stream a file directly in browser (for videos, audio, images, PDFs)
   */
  router.get('/transfer/view/:transferId/:fileIndex', (req, res) => {
    const { transferId, fileIndex } = req.params;
    const transfer = transferEngine.getTransfer(transferId);

    let targetPath = transfer?.files?.[Number(fileIndex)]?.savedPath;
    const historyItem = transferEngine.getHistory().find((h) => h.id === transferId);
    if (!targetPath) {
      targetPath = historyItem?.savedPath;
    }

    // Fallback 1: check query parameter filePath strictly within allowed transfer directories
    if ((!targetPath || !fs.existsSync(targetPath)) && req.query?.filePath) {
      if (isAllowedTransferPath(req.query.filePath)) {
        targetPath = path.resolve(req.query.filePath);
      }
    }

    // Fallback 2: check default downloads directory with sanitized candidate basename
    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
    if (!targetPath || !fs.existsSync(targetPath)) {
      const rawCandidate = req.query?.fileName || historyItem?.firstFileName || transfer?.files?.[Number(fileIndex)]?.name;
      const candidateName = rawCandidate ? path.basename(String(rawCandidate)) : null;
      if (candidateName && candidateName !== '.' && candidateName !== '..') {
        const candidate1 = path.join(defaultDir, candidateName);
        const candidate2 = path.join(defaultDir, 'FileFly', candidateName);
        if (isAllowedTransferPath(candidate1)) {
          targetPath = candidate1;
        } else if (isAllowedTransferPath(candidate2)) {
          targetPath = candidate2;
        }
      }
    }

    // Fallback 3: check transit directory for this transfer
    if (!targetPath || !fs.existsSync(targetPath)) {
      try {
        const transitDir = transferEngine.getTransferDir(transferId);
        if (fs.existsSync(transitDir)) {
          const transitFiles = fs.readdirSync(transitDir);
          if (transitFiles.length > 0) {
            const rawCandidate = req.query?.fileName || historyItem?.firstFileName;
            const candidateName = rawCandidate ? path.basename(String(rawCandidate)) : null;
            const matched = candidateName ? transitFiles.find((f) => f === candidateName) : transitFiles[0];
            if (matched) {
              const fullTransitPath = path.join(transitDir, matched);
              if (isAllowedTransferPath(fullTransitPath)) {
                targetPath = fullTransitPath;
              }
            }
          }
        }
      } catch (_) {}
    }

    if (targetPath && isAllowedTransferPath(targetPath)) {
      res.setHeader('Content-Disposition', buildContentDisposition('inline', path.basename(targetPath)));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(path.resolve(targetPath));
    }

    res.status(404).json({ error: 'File on disk not found' });
  });

  /**
   * Download a completed transfer file (for web/mobile clients)
   */
  router.get('/transfer/download/:transferId/:fileIndex', (req, res) => {
    const { transferId, fileIndex } = req.params;
    const transfer = transferEngine.getTransfer(transferId);
    
    let targetFile = transfer?.files?.[Number(fileIndex)];
    let filePath = targetFile?.savedPath;
    let fileName = targetFile?.name;

    const historyItem = transferEngine.getHistory().find((h) => h.id === transferId);
    if (!filePath) {
      filePath = historyItem?.savedPath;
      fileName = historyItem?.firstFileName || fileName;
    }

    // Fallback 1: check query parameter filePath strictly within allowed transfer directories
    if ((!filePath || !fs.existsSync(filePath)) && req.query?.filePath) {
      if (isAllowedTransferPath(req.query.filePath)) {
        filePath = path.resolve(req.query.filePath);
      }
    }

    // Fallback 2: check default downloads directory with sanitized candidate basename
    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');
    if (!filePath || !fs.existsSync(filePath)) {
      const rawCandidate = req.query?.fileName || fileName || historyItem?.firstFileName;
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

    // Fallback 3: check transit directory for this transfer
    if (!filePath || !fs.existsSync(filePath)) {
      try {
        const transitDir = transferEngine.getTransferDir(transferId);
        if (fs.existsSync(transitDir)) {
          const transitFiles = fs.readdirSync(transitDir);
          if (transitFiles.length > 0) {
            const rawCandidate = req.query?.fileName || fileName || historyItem?.firstFileName;
            const candidateName = rawCandidate ? path.basename(String(rawCandidate)) : null;
            const matched = candidateName ? transitFiles.find((f) => f === candidateName) : transitFiles[0];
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
      const safeName = fileName || req.query?.fileName || path.basename(filePath);
      res.setHeader('Content-Disposition', buildContentDisposition('attachment', safeName));
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

      res.sendFile(path.resolve(filePath), (err) => {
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
    let files = transfer?.files || [];

    const validFiles = files.filter((f) => f.savedPath && fs.existsSync(f.savedPath));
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
   * Transfer History
   */
  const checkHistoryFileExists = (item) => {
    const defaultDir = config.downloadsDir || path.join(os.homedir(), 'Downloads');

    // 1. Direct savedPath check
    if (item.savedPath) {
      try {
        if (fs.existsSync(item.savedPath)) return true;
        if (fs.existsSync(item.savedPath.normalize('NFC'))) return true;
        if (fs.existsSync(item.savedPath.normalize('NFD'))) return true;
      } catch (_) {}
    }

    // 2. Check files array if present
    if (Array.isArray(item.files)) {
      for (const f of item.files) {
        if (f.savedPath) {
          try {
            if (fs.existsSync(f.savedPath)) return true;
            if (fs.existsSync(f.savedPath.normalize('NFC'))) return true;
            if (fs.existsSync(f.savedPath.normalize('NFD'))) return true;
          } catch (_) {}
        }
      }
    }

    // 3. Candidate names
    const names = [];
    if (item.firstFileName) {
      names.push(item.firstFileName);
      names.push(item.firstFileName.normalize('NFC'));
      names.push(item.firstFileName.normalize('NFD'));
      try {
        const dec = Buffer.from(item.firstFileName, 'latin1').toString('utf8');
        if (dec && dec !== item.firstFileName) {
          names.push(dec, dec.normalize('NFC'), dec.normalize('NFD'));
        }
      } catch (_) {}
    }

    const cleanStr = (s) => (s || '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim();

    // Check candidate paths in Downloads and Downloads/FileFly
    for (const n of names) {
      if (!n) continue;
      try {
        if (fs.existsSync(path.join(defaultDir, n))) return true;
        if (fs.existsSync(path.join(defaultDir, 'FileFly', n))) return true;
      } catch (_) {}
    }

    // Scan defaultDir with Unicode bidirectional marks stripped and NFC normalized
    try {
      if (fs.existsSync(defaultDir)) {
        const dirFiles = fs.readdirSync(defaultDir);
        const targetCleanNames = names.map(cleanStr).filter(Boolean).map((n) => n.normalize('NFC').toLowerCase());
        for (const df of dirFiles) {
          const cleanDf = cleanStr(df).normalize('NFC').toLowerCase();
          if (targetCleanNames.includes(cleanDf)) return true;
        }
      }
    } catch (_) {}

    return false;
  };

  router.get('/history', (req, res) => {
    const clientId = req.query?.clientId;
    const isHost = isLocalHostRequest(req);

    let historyList = transferEngine.getHistory();
    if (clientId && !isHost) {
      historyList = historyList.filter((h) => h.senderId === clientId || h.recipientId === clientId);
    } else if (isHost) {
      // Strict privacy: host ONLY sees transfers where host was an involved party (sender or recipient)
      const hostId = config.id;
      historyList = historyList.filter((h) => h.senderId === hostId || h.recipientId === hostId || h.recipientId === 'host');
    } else {
      historyList = [];
    }

    // Enrich history items with live disk existence status (fileExists / isDeleted)
    const enrichedHistory = historyList.map((item) => {
      const exists = checkHistoryFileExists(item);
      return {
        ...item,
        fileExists: exists,
        isDeleted: !exists,
      };
    });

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

    if (targetPath && isAllowedTransferPath(targetPath)) {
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

  return router;
}
