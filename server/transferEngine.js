import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';

const HISTORY_FILE = path.join(os.homedir(), '.filefly', 'history.json');
const TRANSIT_BASE_DIR = path.join(os.tmpdir(), 'filefly_transit');

if (!fs.existsSync(TRANSIT_BASE_DIR)) {
  try {
    fs.mkdirSync(TRANSIT_BASE_DIR, { recursive: true });
  } catch (_) {}
}

export class TransferEngine {
  constructor(config, onEvent = () => {}) {
    this.config = config;
    this.onEvent = onEvent; // Sends targeted events (type, payload, targetIds)
    this.activeTransfers = new Map(); // transferId -> transferState
    this.history = this.loadHistory();
    this.saveHistory();
    this.cleanTransitDirectoryOnStartup();
    this.startPeriodicTransitSweeper();
  }

  loadHistory() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        if (Array.isArray(raw)) {
          const seen = new Set();
          const hostId = this.config?.id;
          const filtered = raw.filter((item) => {
            if (!item || !item.id || seen.has(item.id)) return false;
            seen.add(item.id);
            // Strict Privacy: Only retain records where host was an involved party
            if (hostId && item.senderId && item.recipientId) {
              const isHostParty = item.senderId === hostId || item.recipientId === hostId || item.recipientId === 'host';
              if (!isHostParty) return false;
            }
            return true;
          });
          return filtered;
        }
      }
    } catch (e) {
      console.error('Error loading history:', e);
    }
    return [];
  }

  saveHistory() {
    try {
      const seen = new Set();
      const deduped = (this.history || []).filter((item) => {
        if (!item || !item.id || seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      this.history = deduped;
      const trimmed = deduped.slice(0, 100);
      const historyDir = path.dirname(HISTORY_FILE);
      if (!fs.existsSync(historyDir)) {
        fs.mkdirSync(historyDir, { recursive: true });
      }
      const tempFile = `${HISTORY_FILE}.tmp`;
      const serialized = JSON.stringify(trimmed, null, 2);
      try {
        fs.writeFileSync(tempFile, serialized, 'utf8');
        fs.renameSync(tempFile, HISTORY_FILE);
      } catch (_) {
        fs.writeFileSync(HISTORY_FILE, serialized, 'utf8');
      }
    } catch (e) {
      console.error('Error saving history:', e);
    }
  }

  getSafeFilePath(targetDir, originalName) {
    const resolvedBase = path.resolve(targetDir);
    const fallbackName = `file_${Date.now()}`;
    const rawStr = String(originalName || fallbackName).replace(/\0/g, '').replace(/\\/g, '/');

    // Sanitize path segments and strip traversal ('..', '.') or invalid Windows filename chars
    const safeSegments = rawStr
      .split('/')
      .map((seg) => seg.replace(/[<>:"|?*\x00-\x1F]/g, '_').trim())
      .filter((seg) => seg && seg !== '.' && seg !== '..');

    const safeRelPath = safeSegments.length > 0 ? path.join(...safeSegments) : fallbackName;
    let candidate = path.resolve(resolvedBase, safeRelPath);

    // Guarantee candidate stays strictly inside targetDir
    if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
      candidate = path.resolve(resolvedBase, path.basename(safeRelPath) || fallbackName);
    }

    const parsed = path.parse(candidate);
    let counter = 1;

    while (fs.existsSync(candidate)) {
      const newName = `${parsed.name} (${counter})${parsed.ext}`;
      candidate = path.join(parsed.dir, newName);
      counter++;
    }

    const parentDir = path.dirname(candidate);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    return candidate;
  }

  getTransferDir(transferId) {
    if (transferId) {
      const transfer = this.activeTransfers.get(transferId);
      if (transfer?.isTransit && transfer.transitDir) {
        if (!fs.existsSync(transfer.transitDir)) {
          try {
            fs.mkdirSync(transfer.transitDir, { recursive: true });
          } catch (_) {}
        }
        return transfer.transitDir;
      }
    }
    const targetDir = this.config.downloadsDir || path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(targetDir)) {
      try {
        fs.mkdirSync(targetDir, { recursive: true });
      } catch (_) {}
    }
    return targetDir;
  }

  isTransitTransfer(transferId) {
    const transfer = this.activeTransfers.get(transferId);
    return Boolean(transfer?.isTransit);
  }

  cleanTransitDirectoryOnStartup() {
    try {
      if (fs.existsSync(TRANSIT_BASE_DIR)) {
        const entries = fs.readdirSync(TRANSIT_BASE_DIR);
        for (const entry of entries) {
          const fullPath = path.join(TRANSIT_BASE_DIR, entry);
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch (_) {}
        }
        if (entries.length > 0) {
          console.log(`[FileFly Transit] Cleaned up ${entries.length} stale transit folders on startup.`);
        }
      } else {
        fs.mkdirSync(TRANSIT_BASE_DIR, { recursive: true });
      }
    } catch (err) {
      console.warn('[FileFly Transit] Startup cleanup error:', err.message);
    }
  }

  startPeriodicTransitSweeper() {
    // Run sweeper every 10 minutes
    this.sweeperInterval = setInterval(() => {
      this.sweepStaleTransitFiles();
    }, 10 * 60 * 1000);
    this.sweeperInterval.unref?.();

    // Register process exit cleanup
    const cleanExit = () => {
      try {
        if (fs.existsSync(TRANSIT_BASE_DIR)) {
          fs.rmSync(TRANSIT_BASE_DIR, { recursive: true, force: true });
        }
      } catch (_) {}
    };
    process.once('SIGINT', cleanExit);
    process.once('SIGTERM', cleanExit);
    process.once('exit', cleanExit);
  }

  stop() {
    if (this.sweeperInterval) {
      clearInterval(this.sweeperInterval);
      this.sweeperInterval = null;
    }
    try {
      if (fs.existsSync(TRANSIT_BASE_DIR)) {
        fs.rmSync(TRANSIT_BASE_DIR, { recursive: true, force: true });
      }
    } catch (_) {}
  }

  sweepStaleTransitFiles() {
    try {
      if (!fs.existsSync(TRANSIT_BASE_DIR)) return;
      const now = Date.now();
      const entries = fs.readdirSync(TRANSIT_BASE_DIR);
      for (const entry of entries) {
        const activeTransfer = this.activeTransfers.get(entry);
        if (activeTransfer && !['completed', 'declined', 'cancelled'].includes(activeTransfer.status)) {
          continue;
        }

        const fullPath = path.join(TRANSIT_BASE_DIR, entry);
        try {
          const stats = fs.statSync(fullPath);
          const ageMs = now - stats.mtimeMs;
          const isAborted = activeTransfer && ['declined', 'cancelled'].includes(activeTransfer.status);
          const isExpiredCompleted = activeTransfer?.status === 'completed' && ageMs > 3 * 60 * 1000;
          if (ageMs > 10 * 60 * 1000 || isAborted || isExpiredCompleted) {
            fs.rmSync(fullPath, { recursive: true, force: true });
            console.log(`[FileFly Transit] Swept stale transit folder: ${entry}`);
          }
        } catch (_) {}
      }
    } catch (e) {
      console.warn('[FileFly Transit] Sweeper error:', e.message);
    }
  }

  markTransitFileDownloaded(transferId, fileIndex) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer || !transfer.isTransit) return false;

    if (!transfer.downloadedIndices) {
      transfer.downloadedIndices = new Set();
    }
    transfer.downloadedIndices.add(Number(fileIndex));

    const totalFiles = transfer.files?.length || 1;
    const allDownloaded = transfer.downloadedIndices.size >= totalFiles;

    if (allDownloaded) {
      console.log(`[FileFly Transit] All ${totalFiles} files downloaded for ${transferId}. Scheduling cleanup in 5s.`);
      setTimeout(() => {
        this.cleanupTransitFiles(transferId);
      }, 5000);
      return true;
    }
    return false;
  }

  cleanupTransitFiles(transferId) {
    try {
      const transitDir = path.join(TRANSIT_BASE_DIR, transferId);
      if (fs.existsSync(transitDir)) {
        fs.rmSync(transitDir, { recursive: true, force: true });
        console.log(`[FileFly Transit] Cleaned up temporary transit files for ${transferId}`);
      }
    } catch (e) {
      console.warn(`[FileFly Transit] Error cleaning up transit files for ${transferId}:`, e.message);
    }
  }

  /**
   * Registers a transfer request strictly targeted from sender to recipient
   */
  createTransferRequest(sender, recipient, files, batch = null) {
    const transferId = crypto.randomUUID();
    const totalBytes = files.reduce((acc, f) => acc + (Number(f.size) || 0), 0);

    const isTargetingHost = recipient.id === this.config.id || !recipient.id || recipient.id === 'host';
    const isTransit = !isTargetingHost;
    const transitDir = isTransit ? path.join(TRANSIT_BASE_DIR, transferId) : null;
    if (transitDir && !fs.existsSync(transitDir)) {
      try {
        fs.mkdirSync(transitDir, { recursive: true });
      } catch (_) {}
    }

    const transfer = {
      id: transferId,
      batch: batch || null,
      isHostRecipient: isTargetingHost,
      isTransit,
      transitDir,
      downloadedIndices: new Set(),
      senderRequestIP: sender.requestIP || sender.ip || null,
      senderIsHost: Boolean(sender.isHost),
      sender: {
        id: sender.id,
        name: sender.name,
        ip: sender.ip,
        os: sender.os || 'windows',
      },
      recipient: {
        id: recipient.id,
        name: recipient.name || 'Device',
        ip: recipient.ip,
      },
      files: files.map((f, idx) => ({
        index: idx,
        name: f.name,
        size: Number(f.size) || 0,
        type: f.type || 'application/octet-stream',
        relativePath: f.relativePath || f.name,
        bytesReceived: 0,
        completed: false,
        savedPath: null,
      })),
      tempPaths: new Set(),
      totalBytes,
      bytesTransferred: 0,
      status: 'pending', // pending -> accepted -> transferring -> completed | declined | cancelled
      createdAt: Date.now(),
      startTime: null,
      endTime: null,
      speedBps: 0,
      lastBytesCheck: 0,
      lastSpeedTime: Date.now(),
    };

    this.activeTransfers.set(transferId, transfer);

    // Dispatch notification strictly to recipient client or host
    const targetIds = isTargetingHost ? [this.config.id, 'host'] : [recipient.id];

    this.notifyUI('TRANSFER_REQUEST', transfer, targetIds);

    return transfer;
  }

  /**
   * Handles recipient response (Accept / Decline) and notifies sender
   */
  respondToTransfer(transferId, decision, responderId, acceptedFileNames = null) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return { error: 'Transfer not found' };
    if (transfer.status !== 'pending') {
      return { success: transfer.status === 'accepted', status: transfer.status, transferId };
    }

    const targetIds = [transfer.sender.id, transfer.recipient.id];
    if (transfer.isHostRecipient || transfer.sender.id === this.config.id) {
      targetIds.push(this.config.id, 'host');
    }

    if (decision === 'accept') {
      transfer.status = 'accepted';
      transfer.startTime = Date.now();
      transfer.lastSpeedTime = Date.now();

      if (Array.isArray(acceptedFileNames) && acceptedFileNames.length > 0) {
        const hasRelMatches = transfer.files.some((f) => f.relativePath && acceptedFileNames.includes(f.relativePath));
        transfer.files = transfer.files.filter((f) =>
          hasRelMatches
            ? acceptedFileNames.includes(f.relativePath || f.name)
            : acceptedFileNames.includes(f.name) || acceptedFileNames.includes(f.relativePath)
        );
        transfer.totalBytes = transfer.files.reduce((acc, f) => acc + (f.size || 0), 0);
        transfer.acceptedFileNames = acceptedFileNames;
      }

      // Notify sender and recipient that transfer was accepted
      this.notifyUI('TRANSFER_ACCEPTED', transfer, targetIds);
      return { success: true, status: 'accepted', transferId, acceptedFileNames: transfer.acceptedFileNames || null };
    } else {
      transfer.status = 'declined';

      if (transfer.isTransit) {
        this.cleanupTransitFiles(transferId);
      }

      // Notify sender and recipient that transfer was declined
      this.notifyUI('TRANSFER_DECLINED', transfer, targetIds);
      setTimeout(() => {
        this.activeTransfers.delete(transferId);
      }, 15000).unref?.();
      return { success: true, status: 'declined', transferId };
    }
  }

  /**
   * Updates transfer progress and calculates speed
   */
  updateProgress(transferId, fileIndex, chunkBytes) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    if (transfer.status === 'accepted') {
      transfer.status = 'transferring';
    }

    if (transfer.totalBytes > 0) {
      transfer.bytesTransferred = Math.min(transfer.totalBytes, transfer.bytesTransferred + chunkBytes);
    } else {
      transfer.bytesTransferred += chunkBytes;
    }
    const file = transfer.files[fileIndex];
    if (file) {
      file.bytesReceived = file.size > 0
        ? Math.min(file.size, file.bytesReceived + chunkBytes)
        : file.bytesReceived + chunkBytes;
    }

    const now = Date.now();
    const elapsed = (now - transfer.lastSpeedTime) / 1000;
    if (elapsed >= 0.35) {
      const deltaBytes = transfer.bytesTransferred - transfer.lastBytesCheck;
      transfer.speedBps = Math.max(0, deltaBytes / elapsed);
      transfer.lastBytesCheck = transfer.bytesTransferred;
      transfer.lastSpeedTime = now;

      const progressData = {
        id: transfer.id,
        senderId: transfer.sender.id,
        recipientId: transfer.recipient.id,
        bytesTransferred: transfer.bytesTransferred,
        totalBytes: transfer.totalBytes,
        speedBps: transfer.speedBps,
        fileIndex,
        percentage: transfer.totalBytes > 0
          ? Math.min(100, Math.round((transfer.bytesTransferred / transfer.totalBytes) * 100))
          : 0,
      };

      const targetIds = [transfer.sender.id, transfer.recipient.id];
      if (transfer.isHostRecipient || transfer.sender.id === this.config.id) {
        targetIds.push(this.config.id, 'host');
      }

      // Notify strictly the parties involved in this transfer
      this.notifyUI('TRANSFER_PROGRESS', progressData, targetIds);
    }
  }

  registerTempFile(transferId, filePath) {
    const transfer = this.activeTransfers.get(transferId);
    if (transfer && filePath) {
      if (!transfer.tempPaths) transfer.tempPaths = new Set();
      transfer.tempPaths.add(filePath);
    }
  }

  cleanupIncompleteFiles(transfer) {
    if (!transfer || transfer.status === 'completed') return;
    const candidates = new Set();
    if (transfer.tempPaths) {
      for (const p of transfer.tempPaths) {
        if (p) candidates.add(p);
      }
    }
    if (Array.isArray(transfer.files)) {
      for (const f of transfer.files) {
        if (f && !f.completed && f.savedPath) {
          candidates.add(f.savedPath);
        }
      }
    }
    for (const filePath of candidates) {
      try {
        // Check if any file in transfer already completed with this exact path
        const isCompletedFile = Array.isArray(transfer.files) && transfer.files.some((f) => f.completed && f.savedPath === filePath);
        if (!isCompletedFile && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          fs.unlinkSync(filePath);
          console.log(`[FileFly Cleanup] Removed incomplete file: ${filePath}`);
        }
      } catch (_) {}
    }
  }

  completeFile(transferId, fileIndex, savedPath = null, originalRelName = null) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    let file = null;
    if (originalRelName) {
      const normalizedOrig = String(originalRelName).replace(/\\/g, '/');
      file =
        transfer.files.find(
          (f) => !f.completed && ((f.relativePath || '').replace(/\\/g, '/') === normalizedOrig || f.name === normalizedOrig)
        ) || null;
    }
    if (!file) {
      file = transfer.files[fileIndex] || transfer.files.find((f) => !f.completed) || null;
    }

    if (file) {
      file.completed = true;
      file.savedPath = savedPath;
    }
    if (savedPath && transfer.tempPaths) {
      transfer.tempPaths.delete(savedPath);
    }

    const allCompleted = transfer.files.every((f) => f.completed);
    if (allCompleted) {
      this.completeTransfer(transferId);
    }
  }

  completeTransfer(transferId) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    // Idempotency: Do not process completion multiple times for the same transfer
    if (transfer.status === 'completed') return;

    transfer.status = 'completed';
    transfer.endTime = Date.now();
    transfer.bytesTransferred = transfer.totalBytes;
    transfer.savedPath = transfer.files[0]?.savedPath || null;

    const persistentSavedPath = transfer.isTransit ? null : (transfer.savedPath || transfer.files?.[0]?.savedPath || null);

    const historyItem = {
      id: transfer.id,
      senderId: transfer.sender?.id || null,
      recipientId: transfer.recipient?.id || null,
      senderName: transfer.sender.name,
      recipientName: transfer.recipient.name,
      isTransit: Boolean(transfer.isTransit),
      isHostRecipient: Boolean(transfer.isHostRecipient),
      filesCount: transfer.files.length,
      firstFileName: transfer.files[0]?.name || 'ملف',
      savedPath: persistentSavedPath,
      files: transfer.files.map((f) => ({
        name: f.name,
        size: f.size,
        savedPath: transfer.isTransit ? null : f.savedPath || null,
      })),
      totalBytes: transfer.totalBytes,
      completedAt: Date.now(),
      durationSec: Math.max(1, Math.round((transfer.endTime - (transfer.startTime || transfer.createdAt)) / 1000)),
    };

    // PRIVACY: Only record into server history.json if host is directly involved (sender or recipient)
    const isServerParty = (
      transfer.isHostRecipient || 
      transfer.sender?.id === this.config.id || 
      transfer.recipient?.id === this.config.id
    );

    if (isServerParty) {
      const alreadyInHistory = this.history.some((h) => h.id === transfer.id);
      if (!alreadyInHistory) {
        this.history.unshift(historyItem);
        this.saveHistory();
      }
    }

    // Strictly notify sender and recipient (and host ONLY if host is an involved party)
    const targetIds = [transfer.sender.id, transfer.recipient.id];
    if (isServerParty) {
      targetIds.push(this.config.id, 'host');
    }

    this.notifyUI('TRANSFER_COMPLETED', { ...transfer, historyItem, savedPath: transfer.isHostRecipient ? transfer.savedPath : null }, targetIds);

    // If transit transfer: keep activeTransfer available for the full 3-minute download window before wiping
    if (transfer.isTransit) {
      setTimeout(() => {
        this.cleanupTransitFiles(transferId);
        this.activeTransfers.delete(transferId);
      }, 3.5 * 60 * 1000).unref?.();
    } else {
      setTimeout(() => {
        this.activeTransfers.delete(transferId);
      }, 60000).unref?.();
    }
  }

  cancelTransfer(transferId, reason = 'User cancelled') {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    // Never cancel or delete an already completed transfer
    if (transfer.status === 'completed') return;

    transfer.status = 'cancelled';
    transfer.cancelReason = reason;

    this.cleanupIncompleteFiles(transfer);
    if (transfer.isTransit) {
      this.cleanupTransitFiles(transferId);
    }

    const targetIds = [transfer.sender.id, transfer.recipient.id];
    if (transfer.isHostRecipient || transfer.sender.id === this.config.id) {
      targetIds.push(this.config.id, 'host');
    }

    this.notifyUI('TRANSFER_CANCELLED', { id: transferId, reason }, targetIds);
    this.activeTransfers.delete(transferId);
  }

  removeFileFromTransfer(transferId, fileName) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return { error: 'Transfer not found' };

    // Filter out the requested file (prefer exact relativePath match for folders with duplicate names)
    const files = transfer.files || [];
    const hasExactRel = files.some((f) => f.relativePath && f.relativePath === fileName);
    transfer.files = hasExactRel
      ? files.filter((f) => f.relativePath !== fileName)
      : files.filter((f) => f.name !== fileName);
    transfer.totalBytes = transfer.files.reduce((acc, f) => acc + (f.size || 0), 0);

    if (transfer.files.length === 0) {
      this.cancelTransfer(transferId, 'تم إلغاء جميع الملفات من قبل المرسل');
      return { success: true, cancelled: true };
    }

    const targetIds = [transfer.sender?.id, transfer.recipient?.id];
    if (transfer.isHostRecipient || transfer.sender?.id === this.config.id) {
      targetIds.push(this.config.id, 'host');
    }

    this.notifyUI('TRANSFER_UPDATED', transfer, targetIds);
    return { success: true, files: transfer.files, totalBytes: transfer.totalBytes };
  }

  getTransfer(transferId) {
    return this.activeTransfers.get(transferId);
  }

  buildDirectoryLookupSnapshot() {
    const defaultDir = this.config?.downloadsDir || path.join(os.homedir(), 'Downloads');
    const subDir = path.join(defaultDir, 'FileFly');
    const cleanStr = (s) => (s || '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim();

    const exactFiles = new Set();
    const normalizedDefaultFiles = new Set();

    try {
      if (fs.existsSync(defaultDir)) {
        const dirFiles = fs.readdirSync(defaultDir);
        for (const df of dirFiles) {
          exactFiles.add(path.join(defaultDir, df));
          const cleanDf = cleanStr(df).normalize('NFC').toLowerCase();
          if (cleanDf) normalizedDefaultFiles.add(cleanDf);
        }
      }
    } catch (_) {}

    try {
      if (fs.existsSync(subDir)) {
        const subFiles = fs.readdirSync(subDir);
        for (const sf of subFiles) {
          exactFiles.add(path.join(subDir, sf));
          const cleanSf = cleanStr(sf).normalize('NFC').toLowerCase();
          if (cleanSf) normalizedDefaultFiles.add(cleanSf);
        }
      }
    } catch (_) {}

    return { defaultDir, subDir, exactFiles, normalizedDefaultFiles, cleanStr };
  }

  checkFileExistsOnDisk(item, snapshot = null) {
    if (!item) return false;
    const snap = snapshot || this.buildDirectoryLookupSnapshot();
    const { defaultDir, subDir, exactFiles, normalizedDefaultFiles, cleanStr } = snap;

    const pathExists = (p) => {
      if (!p) return false;
      if (exactFiles.has(p)) return true;
      try {
        if (fs.existsSync(p)) return true;
        if (fs.existsSync(p.normalize('NFC'))) return true;
        if (fs.existsSync(p.normalize('NFD'))) return true;
      } catch (_) {}
      return false;
    };

    // 1. Direct savedPath check
    if (pathExists(item.savedPath)) return true;

    // 2. Check files array if present
    if (Array.isArray(item.files)) {
      for (const f of item.files) {
        if (pathExists(f?.savedPath)) return true;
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

    for (const n of names) {
      if (!n) continue;
      if (exactFiles.has(path.join(defaultDir, n)) || exactFiles.has(path.join(subDir, n))) {
        return true;
      }
      const cleanName = cleanStr(n).normalize('NFC').toLowerCase();
      if (cleanName && normalizedDefaultFiles.has(cleanName)) {
        return true;
      }
    }

    return false;
  }

  enrichHistoryItems(items = [], isHostViewer = true) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const snapshot = this.buildDirectoryLookupSnapshot();
    const hostId = this.config?.id;
    return items.map((item) => {
      const isHostOutgoing = Boolean(
        item.isTransit ||
          (hostId && item.senderId === hostId && item.recipientId && item.recipientId !== hostId && item.recipientId !== 'host')
      );

      // Remote clients or host-outgoing (transit) items are not stored in the host's Downloads dir,
      // so never falsely cross them out as deleted.
      if (!isHostViewer || isHostOutgoing) {
        return {
          ...item,
          savedPath: isHostOutgoing ? null : item.savedPath,
          fileExists: false,
          isDeleted: false,
        };
      }

      const exists = this.checkFileExistsOnDisk(item, snapshot);
      return {
        ...item,
        fileExists: exists,
        isDeleted: !exists,
      };
    });
  }

  getHistory(enriched = true) {
    const base = this.history || [];
    if (!enriched) return base;
    return this.enrichHistoryItems(base, true);
  }

  getHistoryForParty(partyId, isHost = false, enriched = true) {
    const hostId = this.config?.id;
    const raw = this.history || [];
    const filtered = raw.filter((h) => {
      if (!h) return false;
      if (isHost) {
        return h.senderId === hostId || h.recipientId === hostId || h.recipientId === 'host';
      }
      if (partyId) {
        return h.senderId === partyId || h.recipientId === partyId;
      }
      return false;
    });
    return enriched ? this.enrichHistoryItems(filtered, isHost) : filtered;
  }

  clearHistory() {
    this.history = [];
    this.saveHistory();
    return [];
  }

  deleteHistoryItem(itemId) {
    this.history = (this.history || []).filter((h) => h.id !== itemId);
    this.saveHistory();
    return this.history;
  }

  /**
   * Helper to dispatch event to targeted recipients
   */
  notifyUI(eventType, payload, targetIds = null) {
    if (typeof this.onEvent === 'function') {
      this.onEvent({ type: eventType, payload, targetIds });
    }
  }
}
