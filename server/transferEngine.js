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
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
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

  sweepStaleTransitFiles() {
    try {
      if (!fs.existsSync(TRANSIT_BASE_DIR)) return;
      const now = Date.now();
      const entries = fs.readdirSync(TRANSIT_BASE_DIR);
      for (const entry of entries) {
        const activeTransfer = this.activeTransfers.get(entry);
        if (activeTransfer && activeTransfer.status !== 'completed' && activeTransfer.status !== 'declined' && activeTransfer.status !== 'cancelled') {
          continue;
        }

        const fullPath = path.join(TRANSIT_BASE_DIR, entry);
        try {
          const stats = fs.statSync(fullPath);
          const ageMs = now - stats.mtimeMs;
          if (ageMs > 10 * 60 * 1000 || (activeTransfer && ['completed', 'declined', 'cancelled'].includes(activeTransfer.status))) {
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

    const targetIds = [transfer.sender.id, transfer.recipient.id];
    if (transfer.isHostRecipient || transfer.sender.id === this.config.id) {
      targetIds.push(this.config.id, 'host');
    }

    if (decision === 'accept') {
      transfer.status = 'accepted';
      transfer.startTime = Date.now();
      transfer.lastSpeedTime = Date.now();

      if (Array.isArray(acceptedFileNames) && acceptedFileNames.length > 0) {
        transfer.files = transfer.files.filter((f) => acceptedFileNames.includes(f.name));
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
      }, 15000);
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

    transfer.bytesTransferred += chunkBytes;
    const file = transfer.files[fileIndex];
    if (file) {
      file.bytesReceived += chunkBytes;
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

  completeFile(transferId, fileIndex, savedPath = null) {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    const file = transfer.files[fileIndex];
    if (file) {
      file.completed = true;
      file.savedPath = savedPath;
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

    const historyItem = {
      id: transfer.id,
      senderId: transfer.sender?.id || null,
      recipientId: transfer.recipient?.id || null,
      senderName: transfer.sender.name,
      recipientName: transfer.recipient.name,
      filesCount: transfer.files.length,
      firstFileName: transfer.files[0]?.name || 'ملف',
      savedPath: transfer.savedPath || transfer.files?.[0]?.savedPath || null,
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

    // If transit transfer: Fallback safety timeout (3 mins) to wipe files if recipient never downloads
    if (transfer.isTransit) {
      setTimeout(() => {
        this.cleanupTransitFiles(transferId);
      }, 3 * 60 * 1000);
    }

    setTimeout(() => {
      this.activeTransfers.delete(transferId);
    }, 60000);
  }

  cancelTransfer(transferId, reason = 'User cancelled') {
    const transfer = this.activeTransfers.get(transferId);
    if (!transfer) return;

    // Never cancel or delete an already completed transfer
    if (transfer.status === 'completed') return;

    transfer.status = 'cancelled';
    transfer.cancelReason = reason;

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

    // Filter out the requested file
    transfer.files = (transfer.files || []).filter((f) => f.name !== fileName);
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

  checkFileExistsOnDisk(item) {
    if (!item) return false;
    const defaultDir = this.config?.downloadsDir || path.join(os.homedir(), 'Downloads');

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
        if (f?.savedPath) {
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
  }

  getHistory(enriched = true) {
    if (!enriched) return this.history || [];
    return (this.history || []).map((item) => {
      const exists = this.checkFileExistsOnDisk(item);
      return {
        ...item,
        fileExists: exists,
        isDeleted: !exists,
      };
    });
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
