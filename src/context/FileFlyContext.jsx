import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { socketService } from '../services/socketClient.js';
import {
  requestTransferToPeer,
  uploadFilesToPeer,
  waitForTransferApproval,
  cancelTransferOnPeer,
  sendClipboardToPeer,
} from '../services/fileSender.js';
import {
  playTransferRequestSound,
  playSuccessSound,
  playDeclinedSound,
  showSystemNotification,
} from '../utils/soundEffects.js';
import { formatBytes, generateUUID } from '../utils/formatters.js';
import { getServerBaseUrl, setServerBaseUrl } from '../services/serverDiscovery.js';
import {
  getClientOS,
  shortenDeviceName,
  getInitialClientIdentity,
  filterAndDeduplicatePeers,
} from '../hooks/useDeviceIdentity.js';
import { usePwaInstall } from '../hooks/usePwaInstall.js';
import { useTransferHistory } from '../hooks/useTransferHistory.js';

const FileFlyContext = createContext(null);

export function FileFlyProvider({ children }) {
  const [activeServerUrl, setActiveServerUrl] = useState(() => getServerBaseUrl());

  const apiFetch = useCallback((url, options = {}) => {
    const base = getServerBaseUrl();
    const fullUrl = url.startsWith('http') ? url : `${base}${url.startsWith('/') ? '' : '/'}${url}`;
    return fetch(fullUrl, options);
  }, []);

  const updateActiveServer = useCallback((newServerUrl) => {
    const normalized = setServerBaseUrl(newServerUrl);
    if (normalized) {
      setActiveServerUrl(normalized);
      socketService.reconnectTo(normalized);
    }
    return normalized;
  }, []);

  const [isHostMachine, setIsHostMachine] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (
      Boolean(window.fileflyDesktop) ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1'
    ) {
      return true;
    }
    const savedHostIp = localStorage.getItem('filefly_host_ip');
    return Boolean(
      localStorage.getItem('filefly_is_host') === 'true' &&
        savedHostIp &&
        window.location.hostname === savedHostIp
    );
  });

  const [myDevice, setMyDevice] = useState(() => {
    const initialIdentity = getInitialClientIdentity(isHostMachine);
    const savedHostId = typeof window !== 'undefined' ? localStorage.getItem('filefly_host_id') : null;
    const savedHostIp = typeof window !== 'undefined' ? localStorage.getItem('filefly_host_ip') : null;
    return {
      id: isHostMachine && savedHostId ? savedHostId : initialIdentity.id,
      name: initialIdentity.name,
      visible: initialIdentity.visible,
      os: getClientOS(),
      ip: isHostMachine ? savedHostIp || (typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1') : null,
      port: 53316,
      isHost: isHostMachine,
    };
  });

  const [isOnline, setIsOnline] = useState(false);
  const [peers, setPeers] = useState([]);
  const [isScanning, setIsScanning] = useState(false);
  const [isRadarActive, setIsRadarActive] = useState(true);
  const [pendingIncomingRequest, setPendingIncomingRequest] = useState(null);
  const [activeTransfer, setActiveTransfer] = useState(null);

  // Instant Clipboard / Text sharing state
  const [clipboardTargetPeer, setClipboardTargetPeer] = useState(null);
  const [incomingClipboard, setIncomingClipboard] = useState(null);

  // Modals state
  const [isQrModalOpen, setIsQrModalOpen] = useState(false);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const [isRenameModalOpen, setIsRenameModalOpen] = useState(false);
  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);

  const hostDeviceRef = useRef(null);
  const myDeviceRef = useRef(myDevice);
  const isHostRef = useRef(isHostMachine);
  const activeTransferRef = useRef(activeTransfer);
  const uploadControllerRef = useRef(null);
  const cancelledTransfersRef = useRef(new Set());
  const activeBatchRef = useRef(null);

  useEffect(() => {
    myDeviceRef.current = myDevice;
  }, [myDevice]);

  useEffect(() => {
    isHostRef.current = isHostMachine;
  }, [isHostMachine]);

  useEffect(() => {
    activeTransferRef.current = activeTransfer;
  }, [activeTransfer]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('filefly_radar_active', 'true');
    }
  }, []);

  const { deferredInstallPrompt, isAppInstalled, installPwaApp } = usePwaInstall();

  const {
    history,
    setHistory,
    addHistoryRecord,
    mergeClientHistory,
    clearHistory,
    deleteHistoryItem,
  } = useTransferHistory({ isHostMachine, myDeviceRef, apiFetch });

  // Initialize Socket and listeners
  useEffect(() => {
    socketService.connect();

    let disconnectPeersTimer = null;
    const unsubConnection = socketService.on('connection_change', (connected) => {
      setIsOnline(connected);
      if (connected) {
        if (disconnectPeersTimer) {
          clearTimeout(disconnectPeersTimer);
          disconnectPeersTimer = null;
        }
        if (!isHostRef.current) {
          const clientIdentity = getInitialClientIdentity(false);
          socketService.send('REGISTER_PEER', {
            id: clientIdentity.id,
            name: clientIdentity.name,
            visible: clientIdentity.visible,
            os: getClientOS(),
          });
        }
      } else {
        if (disconnectPeersTimer) {
          clearTimeout(disconnectPeersTimer);
          disconnectPeersTimer = null;
        }
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          setPeers([]);
        } else {
          disconnectPeersTimer = setTimeout(() => {
            setPeers([]);
          }, 1500);
        }
      }
    });

    const handleWindowOffline = () => {
      setIsOnline(false);
      setPeers([]);
    };
    window.addEventListener('offline', handleWindowOffline);

    const handlePageExit = () => {
      try {
        const id = myDeviceRef.current?.id;
        if (id) {
          socketService.send('UNREGISTER_PEER', { id });
        }
        socketService.disconnect();
      } catch (_) {}
    };

    const handlePageHide = (e) => {
      if (!e.persisted) {
        handlePageExit();
      }
    };

    const handleVisibilityChange = () => {
      try {
        const id = myDeviceRef.current?.id;
        const isTransferring = activeTransferRef.current?.status === 'transferring';
        if (isTransferring) return;

        if (document.visibilityState === 'hidden') {
          socketService.send('CLIENT_VISIBILITY', { id, inBackground: true });
        } else if (document.visibilityState === 'visible') {
          socketService.send('CLIENT_VISIBILITY', { id, inBackground: false });
        }
      } catch (_) {}
    };

    window.addEventListener('beforeunload', handlePageExit);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const processPeers = (rawPeers, overrideDevice = null, overrideIsHost = null) =>
      filterAndDeduplicatePeers(
        rawPeers,
        overrideDevice || myDeviceRef.current,
        hostDeviceRef.current,
        overrideIsHost !== null ? overrideIsHost : isHostRef.current
      );

    const unsubInitEvent = socketService.on('INIT_STATE', (data) => {
      const host = data.hostDevice || data.device;
      if (host) {
        hostDeviceRef.current = host;
      }

      const isHost = Boolean(
        data.isLocalHost ||
          window.fileflyDesktop ||
          window.location.hostname === 'localhost' ||
          window.location.hostname === '127.0.0.1'
      );

      isHostRef.current = isHost;
      setIsHostMachine(isHost);

      if (isHost && host) {
        const cleanHost = { ...host, name: shortenDeviceName(host.name) };
        setMyDevice(cleanHost);
        myDeviceRef.current = cleanHost;
        if (typeof window !== 'undefined') {
          if (cleanHost.name) localStorage.setItem('filefly_device_name', cleanHost.name);
          if (cleanHost.id) localStorage.setItem('filefly_host_id', cleanHost.id);
          if (cleanHost.ip) localStorage.setItem('filefly_host_ip', cleanHost.ip);
          localStorage.setItem('filefly_is_host', 'true');
        }
        if (data.peers) {
          setPeers(processPeers(data.peers, cleanHost, true));
        }
      } else {
        if (typeof window !== 'undefined' && data.isLocalHost === false) {
          try {
            localStorage.removeItem('filefly_is_host');
          } catch (_) {}
        }
        const clientIdentity = getInitialClientIdentity(false);
        const clientOS = getClientOS();

        const clientDevice = {
          id: clientIdentity.id,
          name: clientIdentity.name,
          os: clientOS,
          visible: clientIdentity.visible,
          isClient: true,
          ip: data.clientIP || window.location.hostname,
        };

        setMyDevice(clientDevice);
        myDeviceRef.current = clientDevice;

        socketService.send('REGISTER_PEER', {
          id: clientIdentity.id,
          name: clientIdentity.name,
          visible: clientIdentity.visible,
          os: clientOS,
        });

        if (data.peers) {
          setPeers(processPeers(data.peers, clientDevice, false));
        }

        try {
          const saved = localStorage.getItem('filefly_client_history');
          if (saved) {
            const parsed = JSON.parse(saved);
            const valid = Array.isArray(parsed) ? parsed.filter((i) => i && (i.id || i.firstFileName)) : [];
            if (valid.length > 0) setHistory(valid);
          }
        } catch (_) {}
      }

      if (isHost) {
        if (data.history && Array.isArray(data.history) && data.history.length > 0) {
          setHistory(data.history);
          if (typeof window !== 'undefined') {
            try {
              localStorage.setItem('filefly_client_history', JSON.stringify(data.history));
            } catch (_) {}
          }
        } else {
          apiFetch('/api/history')
            .then((r) => r.json())
            .then((d) => {
              if (d.history && Array.isArray(d.history)) {
                if (d.downloadsDir) {
                  setMyDevice((prev) => ({ ...prev, downloadsDir: d.downloadsDir }));
                }
                if (d.history.length > 0) {
                  setHistory(d.history);
                  if (typeof window !== 'undefined') {
                    try {
                      localStorage.setItem('filefly_client_history', JSON.stringify(d.history));
                    } catch (_) {}
                  }
                }
              }
            })
            .catch(() => {});
        }
      }
    });

    const unsubClientHistory = socketService.on('CLIENT_HISTORY', (clientHistory) => {
      mergeClientHistory(clientHistory);
    });

    const unsubPeers = socketService.on('PEERS_UPDATE', (peersList) => {
      setPeers(processPeers(peersList));
    });

    const unsubScanStatus = socketService.on('SCAN_STATUS', (status) => {
      const scanning = typeof status === 'boolean' ? status : Boolean(status?.scanning);
      setIsScanning(scanning);
    });

    const unsubDevice = socketService.on('DEVICE_UPDATE', (updated) => {
      if (isHostRef.current) {
        setMyDevice((prev) => ({ ...prev, ...updated }));
      }
    });

    const unsubHostUpdate = socketService.on('HOST_UPDATE', (updatedHost) => {
      if (updatedHost) {
        hostDeviceRef.current = updatedHost;
        if (isHostRef.current) {
          setMyDevice((prev) => ({
            ...prev,
            ...updatedHost,
            name: shortenDeviceName(updatedHost.name || prev.name),
          }));
        }
      }
    });

    // Incoming Clipboard / Text Share
    const unsubClipboard = socketService.on('CLIPBOARD_SHARE', (clip) => {
      if (!clip || !clip.text) return;
      const currentId = myDeviceRef.current?.id;
      if (clip.sender?.id && currentId && clip.sender.id === currentId) return;

      const recipientId = clip.recipient?.id;
      const isTargetedToMe =
        (recipientId && currentId && recipientId === currentId) ||
        (isHostRef.current && (recipientId === 'host' || recipientId === hostDeviceRef.current?.id || !recipientId));

      if (!isTargetedToMe) return;

      setIsQrModalOpen(false);
      setIsHistoryModalOpen(false);
      setIsRenameModalOpen(false);
      setIsInstallModalOpen(false);
      setClipboardTargetPeer(null);

      setIncomingClipboard(clip);
      playTransferRequestSound();

      const senderName = clip.sender?.name || 'جهاز متصل';
      const preview = clip.text.length > 60 ? `${clip.text.slice(0, 60)}...` : clip.text;

      showSystemNotification(`نص جديد من ${senderName}`, {
        body: preview,
        tag: 'filefly-clipboard',
        renotify: true,
      });

      if (window.fileflyDesktop?.revealWindow) {
        window.fileflyDesktop.revealWindow();
      }
      if (window.fileflyDesktop?.showNotification) {
        window.fileflyDesktop.showNotification(`نص وارد من ${senderName} - FileFly`, preview);
      }
    });

    // Incoming File Transfer Request
    const unsubRequest = socketService.on('TRANSFER_REQUEST', (transfer) => {
      const currentId = myDeviceRef.current?.id;

      if (transfer.sender?.id && currentId && transfer.sender.id === currentId) {
        return;
      }

      const recipientId = transfer.recipient?.id;
      const isTargetedToMe =
        (recipientId && currentId && recipientId === currentId) ||
        (isHostRef.current && (recipientId === 'host' || recipientId === hostDeviceRef.current?.id || !recipientId));

      if (!isTargetedToMe) {
        return;
      }

      // Auto-accept subsequent batch files
      if (
        transfer.batch?.batchId &&
        transfer.batch.current > 1 &&
        activeBatchRef.current?.batchId === transfer.batch.batchId &&
        Date.now() < activeBatchRef.current?.expiresAt
      ) {
        apiFetch('/api/transfer/respond', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transferId: transfer.id, decision: 'accept', responderId: currentId }),
        }).catch(() => {});

        setActiveTransfer({
          id: transfer.id,
          direction: 'incoming',
          partnerName: transfer.sender.name,
          filesCount: 1,
          files: transfer.files,
          firstFileName: transfer.files[0]?.name || 'ملف',
          totalBytes: transfer.totalBytes,
          bytesTransferred: 0,
          percentage: 0,
          speedBps: 0,
          status: 'transferring',
          batch: transfer.batch,
        });
        return;
      }

      setIsQrModalOpen(false);
      setIsHistoryModalOpen(false);
      setIsRenameModalOpen(false);
      setIsInstallModalOpen(false);
      setClipboardTargetPeer(null);

      setPendingIncomingRequest(transfer);
      playTransferRequestSound();

      const senderName = transfer.sender?.name || 'جهاز متصل';
      const fileCount = transfer.files?.length || 1;
      const sizeStr = formatBytes(transfer.totalBytes || 0);

      showSystemNotification(`طلب استلام ملف جديد من ${senderName}`, {
        body: `يرغب في إرسال ${fileCount} ملف (${sizeStr}). انقر هنا للقبول أو الرفض.`,
        tag: 'filefly-transfer',
        renotify: true,
      });

      if (window.fileflyDesktop?.revealWindow) {
        window.fileflyDesktop.revealWindow();
      }
      if (window.fileflyDesktop?.showNotification) {
        window.fileflyDesktop.showNotification(
          'طلب استلام ملف جديد - FileFly',
          `الجهاز ${senderName} يرغب في إرسال ${fileCount} ملف (${sizeStr}).`
        );
      }
    });

    const unsubUpdated = socketService.on('TRANSFER_UPDATED', (transfer) => {
      setPendingIncomingRequest((prev) => {
        if (prev?.id === transfer.id) {
          return {
            ...prev,
            files: transfer.files,
            totalBytes: transfer.totalBytes,
          };
        }
        return prev;
      });

      setActiveTransfer((prev) => {
        if (prev?.id === transfer.id) {
          return {
            ...prev,
            files: transfer.files,
            filesCount: transfer.files?.length || 0,
            firstFileName: transfer.files?.[0]?.name || 'ملفات',
            totalBytes: transfer.totalBytes,
          };
        }
        return prev;
      });
    });

    const unsubProgress = socketService.on('TRANSFER_PROGRESS', (progress) => {
      setActiveTransfer((prev) => {
        const currentMyId = myDeviceRef.current?.id;
        const isMyTransfer =
          prev?.id === progress.id ||
          (currentMyId && progress.senderId === currentMyId) ||
          (currentMyId && progress.recipientId === currentMyId) ||
          (isHostRef.current &&
            (progress.recipientId === 'host' ||
              progress.recipientId === hostDeviceRef.current?.id ||
              progress.recipientId === currentMyId));

        if (!isMyTransfer) {
          return prev;
        }

        if (prev?.status === 'completed' || prev?.status === 'declined') {
          return prev;
        }
        if (progress.percentage >= 100) {
          return {
            ...prev,
            bytesTransferred: progress.totalBytes || prev?.totalBytes || 0,
            totalBytes: progress.totalBytes || prev?.totalBytes || 0,
            percentage: 100,
            speedBps: progress.speedBps || 0,
            status: 'completed',
          };
        }
        if (!prev || (prev.id && prev.id !== progress.id)) {
          if (prev?.direction === 'outgoing') {
            return prev;
          }
          return {
            id: progress.id,
            direction: 'incoming',
            partnerName: 'مرسل',
            filesCount: 1,
            firstFileName: 'ملف جاري استلامه',
            bytesTransferred: progress.bytesTransferred || 0,
            totalBytes: progress.totalBytes || 0,
            percentage: progress.percentage || 0,
            speedBps: progress.speedBps || 0,
            status: 'transferring',
          };
        }
        return {
          ...prev,
          bytesTransferred:
            progress.bytesTransferred !== undefined ? progress.bytesTransferred : prev.bytesTransferred,
          totalBytes: progress.totalBytes !== undefined ? progress.totalBytes : prev.totalBytes,
          percentage: progress.percentage !== undefined ? progress.percentage : prev.percentage,
          speedBps: progress.speedBps !== undefined ? progress.speedBps : prev.speedBps,
          status: 'transferring',
        };
      });
    });

    const unsubCompleted = socketService.on('TRANSFER_COMPLETED', (transfer) => {
      const currentMyId = myDeviceRef.current?.id;
      const currentHostId = hostDeviceRef.current?.id;
      const activeId = activeTransferRef.current?.id;
      const resolvedCount = transfer.files?.length || transfer.historyItem?.filesCount || 1;
      const resolvedFirstFileName =
        transfer.historyItem?.firstFileName || transfer.firstFileName || transfer.files?.[0]?.name || 'ملف';

      const isSender = transfer.sender?.id === currentMyId;
      const isRecipient =
        transfer.recipient?.id === currentMyId ||
        (isHostRef.current &&
          (transfer.recipient?.id === 'host' ||
            transfer.recipient?.id === currentHostId ||
            transfer.recipient?.id === currentMyId));
      const isMyActiveSession = activeId === transfer.id;

      if (!isSender && !isRecipient && !isMyActiveSession) {
        return;
      }

      playSuccessSound();
      const isIncomingTransfer = Boolean(
        transfer.direction === 'incoming' || isRecipient || activeTransferRef.current?.direction === 'incoming'
      );

      setActiveTransfer((prev) => {
        const id = transfer.id || prev?.id;
        const firstFileName = resolvedFirstFileName || prev?.firstFileName || 'ملف';
        const isIncoming = isIncomingTransfer || prev?.direction === 'incoming';

        const resolvedSavedPath =
          transfer.savedPath ||
          transfer.historyItem?.savedPath ||
          transfer.files?.[0]?.savedPath ||
          prev?.savedPath ||
          null;
        const resolvedFiles = (transfer.files || transfer.historyItem?.files || prev?.files || []).map(
          (f, idx) => ({
            ...f,
            savedPath: f.savedPath || (idx === 0 ? resolvedSavedPath : null),
          })
        );

        if (!prev || (prev.id && prev.id !== transfer.id)) {
          return {
            id,
            direction: isIncoming ? 'incoming' : 'outgoing',
            partnerName: transfer.sender?.name || prev?.partnerName || 'جهاز',
            filesCount: resolvedCount,
            files: resolvedFiles,
            savedPath: resolvedSavedPath,
            firstFileName,
            totalBytes: transfer.totalBytes || 0,
            bytesTransferred: transfer.totalBytes || 0,
            percentage: 100,
            status: 'completed',
          };
        }
        return {
          ...prev,
          status: 'completed',
          percentage: 100,
          bytesTransferred: prev.totalBytes,
          filesCount: resolvedCount,
          files: resolvedFiles.length ? resolvedFiles : prev?.files || [],
          savedPath: resolvedSavedPath,
        };
      });

      showSystemNotification(
        isIncomingTransfer ? 'اكتمل استلام الملف بنجاح! 🎉' : 'تم إرسال الملف بنجاح! 🎉',
        {
          body: isIncomingTransfer
            ? `تم استلام ${resolvedFirstFileName} بنجاح عبر FileFly.`
            : `تم إرسال ${resolvedFirstFileName} بنجاح عبر FileFly.`,
          tag: 'filefly-transfer',
        }
      );

      const clientHistoryItem = {
        ...(transfer.historyItem || {}),
        id: transfer.id,
        senderId: transfer.sender?.id || transfer.historyItem?.senderId || (isIncomingTransfer ? null : currentMyId),
        recipientId: transfer.recipient?.id || transfer.historyItem?.recipientId || (isIncomingTransfer ? currentMyId : null),
        direction: isIncomingTransfer ? 'incoming' : 'outgoing',
        senderName:
          transfer.sender?.name ||
          (isIncomingTransfer ? transfer.partnerName || 'مرسل' : myDeviceRef.current?.name || 'جهازي'),
        recipientName:
          transfer.recipient?.name ||
          (isIncomingTransfer ? myDeviceRef.current?.name || 'جهازي' : transfer.partnerName || 'مستلم'),
        partnerName: isIncomingTransfer
          ? transfer.sender?.name || 'مرسل'
          : transfer.recipient?.name || 'مستلم',
        firstFileName: resolvedFirstFileName,
        filesCount: resolvedCount,
        totalBytes: transfer.totalBytes || 0,
        savedPath: isIncomingTransfer ? (transfer.savedPath || transfer.historyItem?.savedPath || null) : null,
        fileExists: isIncomingTransfer ? true : false,
        isDeleted: false,
        completedAt: Date.now(),
      };
      addHistoryRecord(clientHistoryItem);

      setTimeout(() => {
        setActiveTransfer((curr) => (curr?.status === 'completed' && curr?.direction !== 'incoming' ? null : curr));
      }, 25000);
    });

    const unsubDeclined = socketService.on('TRANSFER_DECLINED', (transfer) => {
      const isSender = transfer?.sender?.id === myDeviceRef.current?.id;
      if (isSender) {
        playDeclinedSound();
      }
      setActiveTransfer((prev) => {
        if (!prev || (transfer?.id && prev.id && prev.id !== transfer.id)) return prev;
        return {
          ...prev,
          status: 'declined',
          partnerName: transfer.recipient?.name || prev.partnerName,
        };
      });

      const partner = transfer.recipient?.name || 'المستلم';
      showSystemNotification('تم رفض طلب النقل ❌', {
        body: `قام ${partner} برفض طلب نقل الملف.`,
        tag: 'filefly-transfer',
      });

      if (window.fileflyDesktop?.showNotification) {
        window.fileflyDesktop.showNotification('تم رفض طلب النقل - FileFly', `قام ${partner} برفض طلب نقل الملف.`);
      }

      setTimeout(() => {
        setActiveTransfer((curr) => (curr?.status === 'declined' ? null : curr));
      }, 9000);
    });

    const unsubCancelled = socketService.on('TRANSFER_CANCELLED', () => {
      playDeclinedSound();
      setActiveTransfer(null);
      setPendingIncomingRequest(null);
    });

    const unsubHistoryCleared = socketService.on('HISTORY_CLEARED', () => {
      setHistory([]);
      if (typeof window !== 'undefined') {
        try {
          localStorage.removeItem('filefly_client_history');
        } catch (_) {}
      }
    });

    const unsubHistoryDeleted = socketService.on('HISTORY_ITEM_DELETED', (payload) => {
      if (payload?.id) {
        setHistory((prev) => {
          const updated = (prev || []).filter((h) => h.id !== payload.id);
          if (typeof window !== 'undefined') {
            try {
              localStorage.setItem('filefly_client_history', JSON.stringify(updated));
            } catch (_) {}
          }
          return updated;
        });
      }
    });

    return () => {
      if (disconnectPeersTimer) {
        clearTimeout(disconnectPeersTimer);
        disconnectPeersTimer = null;
      }
      window.removeEventListener('offline', handleWindowOffline);
      window.removeEventListener('beforeunload', handlePageExit);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubConnection();
      unsubInitEvent();
      unsubClientHistory();
      unsubPeers();
      unsubScanStatus();
      unsubDevice();
      unsubHostUpdate();
      unsubClipboard();
      unsubRequest();
      unsubUpdated();
      unsubProgress();
      unsubCompleted();
      unsubDeclined();
      unsubCancelled();
      unsubHistoryCleared();
      unsubHistoryDeleted();
    };
  }, [apiFetch, addHistoryRecord, mergeClientHistory, setHistory]);

  const toggleVisibility = async () => {
    const nextState = !myDevice.visible;
    setMyDevice((prev) => ({ ...prev, visible: nextState }));
    localStorage.setItem('filefly_device_visible', String(nextState));

    socketService.send('SET_VISIBILITY', { id: myDevice.id, visible: nextState });

    if (isHostMachine) {
      try {
        await apiFetch('/api/visibility', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visible: nextState }),
        });
      } catch (_) {}
    }
  };

  const updateDeviceName = async (newName) => {
    if (!newName || !newName.trim()) return;
    const name = newName.trim();
    setMyDevice((prev) => ({ ...prev, name }));
    localStorage.setItem('filefly_device_name', name);

    socketService.send('SET_NAME', { id: myDevice.id, name });

    if (isHostMachine) {
      try {
        await apiFetch('/api/device-name', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
      } catch (_) {}
    }
  };

  const updateDownloadsDir = async (newDir) => {
    if (!isHostMachine || !newDir || !newDir.trim()) {
      return { ok: false, error: 'مسار المجلد مطلوب' };
    }
    try {
      const res = await apiFetch('/api/downloads-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadsDir: newDir.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        return { ok: false, error: data?.error || 'تعذر تحديث مجلد الحفظ' };
      }
      setMyDevice((prev) => ({ ...prev, downloadsDir: data.downloadsDir }));
      return { ok: true, downloadsDir: data.downloadsDir };
    } catch (err) {
      return { ok: false, error: err?.message || 'تعذر الاتصال بالسيرفر' };
    }
  };

  const toggleRadar = () => {
    setIsRadarActive((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        localStorage.setItem('filefly_radar_active', String(next));
      }
      socketService.send('SET_RADAR', { active: next });
      return next;
    });
  };

  const refreshPeers = () => {
    socketService.send('REFRESH_PEERS');
  };

  // Clipboard / Text Sharing actions
  const openClipboardModal = useCallback((peer) => {
    if (peer) setClipboardTargetPeer(peer);
  }, []);

  const closeClipboardModal = useCallback(() => {
    setClipboardTargetPeer(null);
  }, []);

  const dismissIncomingClipboard = useCallback(() => {
    setIncomingClipboard(null);
  }, []);

  const sendTextToPeer = useCallback(async (peer, text) => {
    return await sendClipboardToPeer(peer, text, myDeviceRef.current);
  }, []);

  // Accept or decline incoming transfer (supports partial accepted files)
  const respondToIncomingRequest = async (decision, acceptedFiles = null) => {
    if (!pendingIncomingRequest) return;
    const request = pendingIncomingRequest;
    const transferId = request.id;

    if (decision === 'accept') {
      const finalFiles =
        Array.isArray(acceptedFiles) && acceptedFiles.length > 0 ? acceptedFiles : request.files;
      const finalTotalBytes = finalFiles.reduce((acc, f) => acc + (f.size || 0), 0);
      const acceptedFileNames = finalFiles.map((f) => f.relativePath || f.name);

      if (request.batch?.batchId) {
        activeBatchRef.current = {
          batchId: request.batch.batchId,
          expiresAt: Date.now() + 300000,
        };
      }

      setActiveTransfer({
        id: transferId,
        direction: 'incoming',
        partnerName: request.sender.name,
        filesCount: request.batch?.total || finalFiles.length,
        files: finalFiles,
        firstFileName: finalFiles[0]?.name || 'ملفات',
        totalBytes: finalTotalBytes,
        bytesTransferred: 0,
        percentage: 0,
        speedBps: 0,
        status: 'transferring',
        batch: request.batch || null,
      });

      try {
        await apiFetch('/api/transfer/respond', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            transferId,
            decision: 'accept',
            responderId: myDevice.id,
            acceptedFileNames,
          }),
        });
      } catch (_) {}
    } else {
      activeBatchRef.current = null;
      playDeclinedSound();

      setActiveTransfer({
        id: transferId,
        direction: 'incoming',
        partnerName: request.sender.name,
        filesCount: request.files.length,
        firstFileName: request.files[0]?.name || 'ملفات',
        status: 'declined',
        isReceiverDeclined: true,
      });

      setTimeout(() => {
        setActiveTransfer((curr) => (curr?.isReceiverDeclined ? null : curr));
      }, 3500);

      try {
        await apiFetch('/api/transfer/respond', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transferId, decision: 'decline', responderId: myDevice.id }),
        });
      } catch (_) {}
    }

    setPendingIncomingRequest(null);
  };

  // Initiate sending files to a peer (instant WebSocket approval + fallback)
  const sendFilesToDevice = async (peer, fileList) => {
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    const isRecipientPhone = Boolean(
      peer.os === 'ios' ||
        peer.os === 'android' ||
        /iphone|ipad|ipod|android|mobile/i.test(peer.name || '')
    );

    // 1. Mobile phone recipient with multiple files: sequential transfer
    if (isRecipientPhone && files.length > 1) {
      const totalFilesCount = files.length;
      const batchId = generateUUID();

      try {
        for (let i = 0; i < totalFilesCount; i++) {
          if (cancelledTransfersRef.current.has(batchId)) {
            return;
          }

          const currentFile = files[i];
          const singleFileList = [currentFile];
          const batchInfo = {
            batchId,
            current: i + 1,
            total: totalFilesCount,
          };

          const transferState = {
            id: null,
            direction: 'outgoing',
            partnerName: peer.name,
            filesCount: totalFilesCount,
            files: [currentFile],
            firstFileName: `${currentFile.name} (${i + 1} من ${totalFilesCount})`,
            totalBytes: currentFile.size || 0,
            bytesTransferred: 0,
            percentage: 0,
            speedBps: 0,
            status: i === 0 ? 'waiting_approval' : 'transferring',
            batch: batchInfo,
          };

          setActiveTransfer(transferState);

          const { transferId, targetBaseUrl } = await requestTransferToPeer(
            peer,
            singleFileList,
            myDevice,
            batchInfo
          );
          transferState.id = transferId;
          transferState.targetBaseUrl = targetBaseUrl;
          setActiveTransfer({ ...transferState });

          const approval = await waitForTransferApproval(
            targetBaseUrl,
            transferId,
            () => cancelledTransfersRef.current.has(transferId) || cancelledTransfersRef.current.has(batchId),
            60000
          );

          if (cancelledTransfersRef.current.has(transferId) || cancelledTransfersRef.current.has(batchId)) {
            return;
          }

          if (approval.status === 'declined' || approval.status === 'cancelled') {
            playDeclinedSound();
            setActiveTransfer({ ...transferState, status: 'declined' });
            setTimeout(() => {
              setActiveTransfer((curr) => (curr?.status === 'declined' ? null : curr));
            }, 6000);
            return;
          }

          if (approval.status !== 'accepted') {
            setActiveTransfer({ ...transferState, status: 'timeout' });
            setTimeout(() => {
              setActiveTransfer((curr) => (curr?.status === 'timeout' ? null : curr));
            }, 6000);
            return;
          }

          transferState.status = 'transferring';
          setActiveTransfer({ ...transferState });

          await new Promise((resolve, reject) => {
            uploadControllerRef.current = uploadFilesToPeer(
              targetBaseUrl,
              transferId,
              singleFileList,
              (progress) => {
                setActiveTransfer((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    bytesTransferred: progress.loaded,
                    totalBytes: progress.total,
                    percentage: progress.percentage,
                    speedBps: progress.speedBps,
                    status: 'transferring',
                  };
                });
                socketService.send('CLIENT_TRANSFER_PROGRESS', {
                  id: transferId,
                  bytesTransferred: progress.loaded,
                  totalBytes: progress.total,
                  percentage: progress.percentage,
                  speedBps: progress.speedBps,
                });
              },
              () => {
                socketService.send('CLIENT_TRANSFER_COMPLETED', { id: transferId });
                resolve();
              },
              (err) => reject(err)
            );
          });

          addHistoryRecord({
            id: transferId,
            senderId: myDeviceRef.current?.id || null,
            recipientId: peer.id || null,
            direction: 'outgoing',
            senderName: myDeviceRef.current?.name || 'جهازي',
            recipientName: peer.name,
            partnerName: peer.name,
            filesCount: 1,
            firstFileName: currentFile.name,
            totalBytes: currentFile.size,
            fileExists: false,
            isDeleted: false,
            completedAt: Date.now(),
          });

          if (i < totalFilesCount - 1) {
            setActiveTransfer((prev) =>
              prev
                ? {
                    ...prev,
                    percentage: 100,
                    status: 'transferring',
                    firstFileName: `تم نقل ${currentFile.name}، جاري بدء الملف التالي (${i + 2}/${totalFilesCount})...`,
                  }
                : null
            );
            await new Promise((r) => setTimeout(r, 1500));
          }
        }

        playSuccessSound();
        setActiveTransfer((prev) => (prev ? { ...prev, status: 'completed', percentage: 100 } : null));
        setTimeout(() => {
          setActiveTransfer((curr) => (curr?.status === 'completed' ? null : curr));
        }, 7000);
      } catch (err) {
        if (cancelledTransfersRef.current.has(batchId)) {
          return;
        }
        playDeclinedSound();
        console.error('Sequential transfer failed:', err);
        setActiveTransfer((prev) => ({
          ...(prev || {}),
          status: 'error',
          errorMessage: err.message,
        }));
        setTimeout(() => {
          setActiveTransfer((curr) => (curr?.status === 'error' ? null : curr));
        }, 7000);
      }
      return;
    }

    // 2. Desktop / PC recipient (or single file): Direct batch upload
    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    let filesToUpload = files;

    const transferState = {
      id: null,
      direction: 'outgoing',
      partnerName: peer.name,
      filesCount: files.length,
      files,
      firstFileName: files[0]?.name || 'ملف',
      totalBytes,
      bytesTransferred: 0,
      percentage: 0,
      speedBps: 0,
      status: 'waiting_approval',
      batch: null,
    };

    setActiveTransfer(transferState);

    try {
      const { transferId, targetBaseUrl } = await requestTransferToPeer(peer, files, myDevice, null);
      transferState.id = transferId;
      transferState.targetBaseUrl = targetBaseUrl;
      setActiveTransfer({ ...transferState });

      const approval = await waitForTransferApproval(
        targetBaseUrl,
        transferId,
        () => cancelledTransfersRef.current.has(transferId),
        60000
      );

      if (cancelledTransfersRef.current.has(transferId)) {
        return;
      }

      if (approval.status === 'declined' || approval.status === 'cancelled') {
        playDeclinedSound();
        setActiveTransfer({
          ...transferState,
          status: 'declined',
        });
        setTimeout(() => {
          setActiveTransfer((curr) => (curr?.status === 'declined' ? null : curr));
        }, 6000);
        return;
      }

      if (approval.status !== 'accepted') {
        setActiveTransfer({
          ...transferState,
          status: 'timeout',
        });
        setTimeout(() => {
          setActiveTransfer((curr) => (curr?.status === 'timeout' ? null : curr));
        }, 6000);
        return;
      }

      const getFileKey = (f) => f.relativePath || f.webkitRelativePath || f.name;

      if (Array.isArray(approval.acceptedFileNames) && approval.acceptedFileNames.length > 0) {
        const hasRelMatches = files.some((f) => approval.acceptedFileNames.includes(getFileKey(f)));
        filesToUpload = files.filter((f) =>
          hasRelMatches
            ? approval.acceptedFileNames.includes(getFileKey(f))
            : approval.acceptedFileNames.includes(f.name) || approval.acceptedFileNames.includes(getFileKey(f))
        );
      }

      const liveRemainingFiles = activeTransferRef.current?.files;
      if (Array.isArray(liveRemainingFiles) && liveRemainingFiles.length > 0) {
        const remainingKeys = new Set(liveRemainingFiles.map(getFileKey));
        filesToUpload = filesToUpload.filter((f) => remainingKeys.has(getFileKey(f)));
      }

      if (filesToUpload.length === 0) {
        return;
      }

      transferState.status = 'transferring';
      transferState.files = filesToUpload;
      transferState.filesCount = filesToUpload.length;
      transferState.firstFileName = filesToUpload[0]?.name || 'ملفات';
      transferState.totalBytes = filesToUpload.reduce((acc, f) => acc + (f.size || 0), 0);
      setActiveTransfer({ ...transferState });

      uploadControllerRef.current = uploadFilesToPeer(
        targetBaseUrl,
        transferId,
        filesToUpload,
        (progress) => {
          setActiveTransfer((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              bytesTransferred: progress.loaded,
              totalBytes: progress.total,
              percentage: progress.percentage,
              speedBps: progress.speedBps,
              status: 'transferring',
            };
          });

          socketService.send('CLIENT_TRANSFER_PROGRESS', {
            id: transferId,
            bytesTransferred: progress.loaded,
            totalBytes: progress.total,
            percentage: progress.percentage,
            speedBps: progress.speedBps,
          });
        },
        () => {
          socketService.send('CLIENT_TRANSFER_COMPLETED', { id: transferId });
          playSuccessSound();
          setActiveTransfer((prev) => {
            if (!prev) return null;
            return { ...prev, status: 'completed', percentage: 100 };
          });

          addHistoryRecord({
            id: transferId,
            senderId: myDeviceRef.current?.id || null,
            recipientId: peer.id || null,
            direction: 'outgoing',
            senderName: myDeviceRef.current?.name || 'جهازي',
            recipientName: peer.name,
            partnerName: peer.name,
            filesCount: filesToUpload.length,
            firstFileName: filesToUpload[0]?.name || 'ملفات',
            totalBytes: filesToUpload.reduce((acc, f) => acc + (f.size || 0), 0),
            fileExists: false,
            isDeleted: false,
            completedAt: Date.now(),
          });

          setTimeout(() => {
            setActiveTransfer((curr) => (curr?.status === 'completed' ? null : curr));
          }, 6000);
        },
        (err) => {
          if (cancelledTransfersRef.current.has(transferId)) {
            return;
          }
          playDeclinedSound();
          console.error('Upload failed:', err);
          setActiveTransfer((prev) => {
            if (!prev) return null;
            return { ...prev, status: 'error', errorMessage: err.message };
          });
          setTimeout(() => {
            setActiveTransfer((curr) => (curr?.status === 'error' ? null : curr));
          }, 6000);
        }
      );
    } catch (err) {
      playDeclinedSound();
      console.error('Transfer initiation failed:', err);
      setActiveTransfer({
        ...transferState,
        status: 'error',
        errorMessage: err.message,
      });
      setTimeout(() => {
        setActiveTransfer((curr) => (curr?.status === 'error' ? null : curr));
      }, 6000);
    }
  };

  const dismissActiveTransfer = useCallback(() => {
    setActiveTransfer(null);
  }, []);

  const cancelActiveTransfer = () => {
    const current = activeTransferRef.current || activeTransfer;
    if (current?.status === 'completed') {
      setActiveTransfer(null);
      return;
    }

    const transferId = current?.id;
    const batchId = current?.batch?.batchId;
    const targetBaseUrl = current?.targetBaseUrl;

    if (batchId) {
      cancelledTransfersRef.current.add(batchId);
    }

    if (transferId) {
      cancelledTransfersRef.current.add(transferId);

      socketService.send('CANCEL_TRANSFER', {
        transferId,
        id: transferId,
        reason: 'User cancelled request',
      });

      cancelTransferOnPeer(targetBaseUrl, transferId, 'User cancelled request');
    }

    if (uploadControllerRef.current) {
      try {
        uploadControllerRef.current.abort();
      } catch (_) {}
      uploadControllerRef.current = null;
    }

    playDeclinedSound();
    setActiveTransfer(null);
  };

  const removeSenderFile = async (fileKey) => {
    const current = activeTransferRef.current;
    if (!current || !current.files || current.files.length === 0) return;

    const getKey = (f) => f.relativePath || f.webkitRelativePath || f.name;
    const hasExactKey = current.files.some((f) => getKey(f) === fileKey);
    const remainingFiles = hasExactKey
      ? current.files.filter((f) => getKey(f) !== fileKey)
      : current.files.filter((f) => f.name !== fileKey);
    if (remainingFiles.length === 0) {
      cancelActiveTransfer();
      return;
    }

    const remainingTotalBytes = remainingFiles.reduce((acc, f) => acc + (f.size || 0), 0);
    setActiveTransfer((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        files: remainingFiles,
        filesCount: remainingFiles.length,
        firstFileName: remainingFiles[0]?.name || 'ملف',
        totalBytes: remainingTotalBytes,
      };
    });

    if (current.id) {
      socketService.send('REMOVE_FILE_FROM_TRANSFER', {
        transferId: current.id,
        fileName: fileKey,
      });

      try {
        const baseUrl = (current.targetBaseUrl || '').replace(/\/$/, '');
        const targetUrl = baseUrl ? `${baseUrl}/api/transfer/remove-file` : '/api/transfer/remove-file';
        await fetch(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transferId: current.id, fileName: fileKey }),
        });
      } catch (e) {
        console.error('Failed to notify peer of removed file via HTTP:', e);
      }
    }
  };

  const openFile = async (itemOrTransfer) => {
    const transferId = itemOrTransfer?.id;
    const fileName = itemOrTransfer?.firstFileName || itemOrTransfer?.name;
    const savedPath = itemOrTransfer?.savedPath;

    if (isHostMachine) {
      if (typeof window !== 'undefined' && window.fileflyDesktop?.openFile && savedPath) {
        window.fileflyDesktop.openFile(savedPath);
        return;
      }
      try {
        const res = await apiFetch('/api/open-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transferId, fileName, filePath: savedPath }),
        });
        if (!res.ok && transferId) {
          window.open(`${getServerBaseUrl()}/api/transfer/view/${transferId}/0`, '_blank');
        }
      } catch (_) {
        if (transferId) {
          window.open(`${getServerBaseUrl()}/api/transfer/view/${transferId}/0`, '_blank');
        }
      }
    } else if (transferId) {
      window.open(`${getServerBaseUrl()}/api/transfer/view/${transferId}/0`, '_blank');
    }
  };

  const openFolder = async (itemOrTransfer) => {
    const transferId = itemOrTransfer?.id;
    const fileName = itemOrTransfer?.firstFileName || itemOrTransfer?.name;
    const savedPath = itemOrTransfer?.savedPath;

    if (isHostMachine) {
      if (typeof window !== 'undefined' && window.fileflyDesktop?.showInFolder && savedPath) {
        window.fileflyDesktop.showInFolder(savedPath);
        return;
      }
      try {
        await apiFetch('/api/open-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transferId, fileName, filePath: savedPath }),
        });
      } catch (e) {
        console.error('Failed to open folder:', e);
      }
    }
  };

  return (
    <FileFlyContext.Provider
      value={{
        myDevice,
        isOnline,
        isMobileClient:
          typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || ''),
        peers,
        history,
        setHistory,
        mergeClientHistory,
        isScanning,
        isRadarActive,
        toggleRadar,
        activeTransfer,
        pendingIncomingRequest,
        clipboardTargetPeer,
        openClipboardModal,
        closeClipboardModal,
        sendTextToPeer,
        incomingClipboard,
        dismissIncomingClipboard,
        isQrModalOpen,
        isHistoryModalOpen,
        isRenameModalOpen,
        isInstallModalOpen,
        setIsQrModalOpen,
        setIsHistoryModalOpen,
        setIsRenameModalOpen,
        setIsInstallModalOpen,
        deferredInstallPrompt,
        isAppInstalled,
        installPwaApp,
        toggleVisibility,
        updateDeviceName,
        updateDownloadsDir,
        refreshPeers,
        openFile,
        openFolder,
        isHostMachine: Boolean(myDevice?.isHost || isHostMachine),
        respondToIncomingRequest,
        sendFilesToDevice,
        cancelActiveTransfer,
        removeSenderFile,
        dismissActiveTransfer,
        activeServerUrl,
        updateActiveServer,
        apiFetch,
        clearHistory,
        deleteHistoryItem,
        reconnectSocket: () => socketService.reconnectNow(),
      }}
    >
      {children}
    </FileFlyContext.Provider>
  );
}

export function useFileFly() {
  const context = useContext(FileFlyContext);
  if (!context) {
    throw new Error('useFileFly must be used within a FileFlyProvider');
  }
  return context;
}
