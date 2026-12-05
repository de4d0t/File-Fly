import { useState, useCallback } from 'react';

export function getDeletedHistoryIds() {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem('filefly_deleted_history_ids');
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch (_) {
    return new Set();
  }
}

export function recordDeletedHistoryIds(ids = []) {
  if (typeof window === 'undefined' || !ids.length) return;
  try {
    const set = getDeletedHistoryIds();
    ids.forEach((id) => {
      if (id) set.add(id);
    });
    const trimmed = Array.from(set).slice(-200);
    localStorage.setItem('filefly_deleted_history_ids', JSON.stringify(trimmed));
  } catch (_) {}
}

export function useTransferHistory({ isHostMachine, myDeviceRef, apiFetch }) {
  const [history, setHistory] = useState(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('filefly_client_history');
        if (saved) {
          const parsed = JSON.parse(saved);
          return Array.isArray(parsed) ? parsed.filter((i) => i && (i.id || i.firstFileName)) : [];
        }
      } catch (_) {}
    }
    return [];
  });

  const addHistoryRecord = useCallback((record) => {
    setHistory((prev) => {
      const updated = [record, ...(prev || []).filter((h) => h.id !== record.id)].slice(0, 60);
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem('filefly_client_history', JSON.stringify(updated));
        } catch (_) {}
      }
      return updated;
    });
  }, []);

  const mergeClientHistory = useCallback((clientHistory) => {
    if (!Array.isArray(clientHistory) || clientHistory.length === 0) return;
    const deletedIds = getDeletedHistoryIds();
    const filteredIncoming = clientHistory.filter((item) => item?.id && !deletedIds.has(item.id));
    if (filteredIncoming.length === 0) return;

    setHistory((prev) => {
      const map = new Map();
      [...(prev || [])].forEach((item) => {
        if (item?.id && !deletedIds.has(item.id)) map.set(item.id, item);
      });
      filteredIncoming.forEach((item) => {
        if (item?.id) {
          const existing = map.get(item.id) || {};
          map.set(item.id, { ...existing, ...item });
        }
      });
      const merged = Array.from(map.values())
        .sort((a, b) => (b.completedAt || b.timestamp || 0) - (a.completedAt || a.timestamp || 0))
        .slice(0, 60);
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem('filefly_client_history', JSON.stringify(merged));
        } catch (_) {}
      }
      return merged;
    });
  }, []);

  const clearHistory = useCallback(async () => {
    setHistory((prev) => {
      const currentItems = prev || [];
      if (!(isHostMachine || myDeviceRef.current?.isHost)) {
        recordDeletedHistoryIds(currentItems.map((h) => h?.id).filter(Boolean));
      }
      return [];
    });

    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem('filefly_client_history');
      } catch (_) {}
    }

    if (isHostMachine || myDeviceRef.current?.isHost) {
      try {
        await apiFetch('/api/history/clear', { method: 'POST' });
      } catch (_) {}
    }
  }, [isHostMachine, myDeviceRef, apiFetch]);

  const deleteHistoryItem = useCallback(async (itemId) => {
    if (!itemId) return;
    setHistory((prev) => {
      const updated = (prev || []).filter((h) => h.id !== itemId);
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem('filefly_client_history', JSON.stringify(updated));
        } catch (_) {}
      }
      return updated;
    });

    if (isHostMachine || myDeviceRef.current?.isHost) {
      try {
        await apiFetch(`/api/history/delete/${encodeURIComponent(itemId)}`, { method: 'POST' });
      } catch (_) {}
    } else {
      recordDeletedHistoryIds([itemId]);
    }
  }, [isHostMachine, myDeviceRef, apiFetch]);

  return {
    history,
    setHistory,
    addHistoryRecord,
    mergeClientHistory,
    clearHistory,
    deleteHistoryItem,
  };
}
