import { getServerBaseUrl } from './serverDiscovery.js';
import { socketService } from './socketClient.js';
import { generateUUID } from '../utils/formatters.js';

/**
 * High-speed file sender service with chunk/stream upload & progress tracking
 */

export async function requestTransferToPeer(peer, files, myDevice, batch = null) {
  const fileMetaList = Array.from(files).map((file) => ({
    name: file.name,
    size: file.size,
    type: file.type || 'application/octet-stream',
    relativePath: file.relativePath || file.webkitRelativePath || file.name,
  }));

  const localBaseUrl = getServerBaseUrl();
  
  // If recipient is a web client (e.g. phone/browser) or shares the host, route through local server
  let targetBaseUrl = localBaseUrl;
  if (peer.isWebClient || !peer.ip || peer.ip === myDevice.ip || peer.ip === '127.0.0.1' || peer.ip === window.location.hostname) {
    targetBaseUrl = localBaseUrl;
  } else {
    // Try peer's server endpoint, fallback to local host
    targetBaseUrl = `http://${peer.ip}:${peer.port || 53316}`;
  }

  const payload = {
    sender: {
      id: myDevice.id,
      name: myDevice.name,
      ip: myDevice.ip,
      os: myDevice.os,
    },
    recipient: {
      id: peer.id,
      name: peer.name,
      ip: peer.ip,
    },
    files: fileMetaList,
    batch: batch || null,
  };

  let response;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);

    response = await fetch(`${targetBaseUrl}/api/transfer/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
  } catch (err) {
    // If remote connection timed out or failed, fallback to local server immediately
    if (targetBaseUrl !== localBaseUrl) {
      targetBaseUrl = localBaseUrl;
      response = await fetch(`${targetBaseUrl}/api/transfer/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      throw err;
    }
  }

  if (!response || !response.ok) {
    throw new Error(`فشل إرسال طلب النقل (${response?.status || 'Network Error'})`);
  }

  const result = await response.json();
  return {
    transferId: result.transferId,
    targetBaseUrl,
  };
}

/**
 * Polls receiver's approval status
 */
export async function checkTransferApproval(targetBaseUrl, transferId) {
  const response = await fetch(`${targetBaseUrl}/api/transfer/status/${transferId}`);
  if (!response.ok) return { status: 'declined' };
  return await response.json();
}

/**
 * Waits for recipient approval using instant WebSocket events with HTTP fallback for cross-server transfers
 */
export function waitForTransferApproval(targetBaseUrl, transferId, shouldAbort = () => false, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;

    const cleanup = (unsubs = []) => {
      unsubs.forEach((fn) => {
        try { fn(); } catch (_) {}
      });
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
    };

    const finish = (result, unsubs) => {
      if (settled) return;
      settled = true;
      cleanup(unsubs);
      resolve(result);
    };

    const unsubs = [];

    unsubs.push(
      socketService.on('TRANSFER_ACCEPTED', (payload) => {
        if (payload?.id === transferId) {
          finish({ status: 'accepted', acceptedFileNames: payload.acceptedFileNames || null }, unsubs);
        }
      })
    );

    unsubs.push(
      socketService.on('TRANSFER_DECLINED', (payload) => {
        if (payload?.id === transferId) {
          finish({ status: 'declined' }, unsubs);
        }
      })
    );

    unsubs.push(
      socketService.on('TRANSFER_CANCELLED', (payload) => {
        if (!payload?.id || payload.id === transferId) {
          finish({ status: 'cancelled' }, unsubs);
        }
      })
    );

    // Fallback poll (for PC-to-PC separate server instances or brief socket reconnects)
    pollTimer = setInterval(async () => {
      if (settled) return;
      if (shouldAbort()) {
        finish({ status: 'cancelled' }, unsubs);
        return;
      }
      try {
        const statusRes = await checkTransferApproval(targetBaseUrl, transferId);
        if (statusRes.status === 'accepted' || statusRes.status === 'declined' || statusRes.status === 'cancelled') {
          finish(statusRes, unsubs);
        }
      } catch (_) {}
    }, 1500);

    timeoutTimer = setTimeout(() => {
      finish({ status: 'timeout' }, unsubs);
    }, timeoutMs);
  });
}

/**
 * Sends instant text / clipboard content to a peer via WebSocket or direct peer HTTP endpoint
 */
export async function sendClipboardToPeer(peer, text, myDevice) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText) throw new Error('النص فارغ');

  const localBaseUrl = getServerBaseUrl();
  const isSameServer =
    peer.isWebClient ||
    peer.isHost ||
    !peer.ip ||
    peer.ip === myDevice.ip ||
    peer.ip === '127.0.0.1' ||
    peer.ip === window.location.hostname;

  const payload = {
    id: generateUUID(),
    sender: {
      id: myDevice.id,
      name: myDevice.name,
      os: myDevice.os,
      ip: myDevice.ip,
    },
    recipient: {
      id: peer.id,
      name: peer.name,
      ip: peer.ip,
    },
    text: cleanText,
  };

  if (isSameServer && socketService.isConnected) {
    socketService.send('CLIPBOARD_SHARE', payload);
    return { ok: true, id: payload.id };
  }

  let targetBaseUrl = isSameServer ? localBaseUrl : `http://${peer.ip}:${peer.port || 53316}`;
  let res;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 2000);
    res = await fetch(`${targetBaseUrl}/api/clipboard/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(t);
  } catch (err) {
    if (targetBaseUrl !== localBaseUrl) {
      res = await fetch(`${localBaseUrl}/api/clipboard/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      throw err;
    }
  }

  if (!res || !res.ok) {
    throw new Error('فشل إرسال النص إلى الجهاز');
  }
  return { ok: true, id: payload.id };
}

/**
 * Uploads files to target peer with real-time XHR progress & smooth speed calculation
 */
export function uploadFilesToPeer(targetBaseUrl, transferId, files, onProgress, onComplete, onError) {
  const formData = new FormData();
  formData.append('transferId', transferId);

  Array.from(files).forEach((file) => {
    formData.append('files', file, file.relativePath || file.webkitRelativePath || file.name);
  });

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${targetBaseUrl}/api/transfer/upload?transferId=${encodeURIComponent(transferId)}`, true);
  xhr.setRequestHeader('x-transfer-id', transferId);

  let lastLoaded = 0;
  let lastTime = Date.now();
  let currentSpeed = 0;

  xhr.upload.onprogress = (event) => {
    if (event.lengthComputable) {
      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;

      if (elapsed >= 0.2) {
        const instantSpeed = Math.max(0, (event.loaded - lastLoaded) / elapsed);
        currentSpeed = currentSpeed === 0 ? instantSpeed : (currentSpeed * 0.6 + instantSpeed * 0.4);
        lastLoaded = event.loaded;
        lastTime = now;
      }

      const percentage = event.total > 0
        ? Math.min(100, Math.round((event.loaded / event.total) * 100))
        : 0;

      onProgress({
        loaded: event.loaded,
        total: event.total,
        percentage,
        speedBps: currentSpeed,
      });
    }
  };

  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      onComplete();
    } else {
      onError(new Error(`فشل الرفع برمز: ${xhr.status}`));
    }
  };

  xhr.onerror = () => {
    onError(new Error('حدث خطأ في الاتصال أثناء نقل الملف'));
  };

  xhr.onabort = () => {
    onError(new Error('تم إلغاء النقل'));
  };

  xhr.send(formData);

  return {
    abort: () => xhr.abort(),
  };
}

/**
 * Notifies recipient/server that the transfer has been cancelled by the user
 */
export async function cancelTransferOnPeer(targetBaseUrl, transferId, reason = 'User cancelled') {
  if (!transferId) return;
  try {
    const localBaseUrl = getServerBaseUrl();
    const url = targetBaseUrl || localBaseUrl;
    await fetch(`${url}/api/transfer/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transferId, reason }),
    });
  } catch (err) {
    console.warn('[fileSender] cancelTransferOnPeer failed:', err);
  }
}

