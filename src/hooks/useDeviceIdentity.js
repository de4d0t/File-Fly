import { generateUUID } from '../utils/formatters.js';

export function getClientOS() {
  if (typeof navigator === 'undefined') return 'browser';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Mac/i.test(ua)) return 'mac';
  if (/Win/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return 'browser';
}

export function getClientBrandInfo() {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';

  if (/ipad/i.test(ua)) return { os: 'ios', label: 'iPad' };
  if (/iphone|ipod/i.test(ua)) return { os: 'ios', label: 'iPhone' };

  if (/android/i.test(ua)) {
    if (/samsung|sm-[a-z0-9]+/i.test(ua)) return { os: 'android', label: 'Samsung' };
    if (/redmi/i.test(ua)) return { os: 'android', label: 'Redmi' };
    if (/xiaomi|poco/i.test(ua)) return { os: 'android', label: 'Xiaomi' };
    if (/pixel/i.test(ua)) return { os: 'android', label: 'Pixel' };
    if (/huawei/i.test(ua)) return { os: 'android', label: 'Huawei' };
    if (/honor/i.test(ua)) return { os: 'android', label: 'Honor' };
    if (/oppo/i.test(ua)) return { os: 'android', label: 'OPPO' };
    if (/vivo/i.test(ua)) return { os: 'android', label: 'vivo' };
    if (/oneplus/i.test(ua)) return { os: 'android', label: 'OnePlus' };
    if (/realme/i.test(ua)) return { os: 'android', label: 'Realme' };
    return { os: 'android', label: 'Android' };
  }

  if (/mac/i.test(ua)) return { os: 'mac', label: 'Mac' };
  if (/win/i.test(ua)) return { os: 'windows', label: 'PC' };
  if (/linux/i.test(ua)) return { os: 'linux', label: 'Linux' };

  return { os: 'browser', label: 'Device' };
}

export function getClientDefaultName(clientId) {
  const brand = getClientBrandInfo();
  const shortCode = (
    clientId ? clientId.replace(/[^a-zA-Z0-9]/g, '').slice(-4) : Math.random().toString(36).slice(-4)
  ).toUpperCase();
  return `${brand.label}-${shortCode}`;
}

/**
 * Cleans long generic Windows hostnames (e.g. DESKTOP-8K2Q1M9 (Windows) -> PC-8K2Q)
 */
export function shortenDeviceName(rawName) {
  if (!rawName) return 'PC';
  let name = rawName.trim().replace(/\s*\(Windows\)\s*$/i, '');
  if (name === 'main computer' || name === 'جهازي') return 'PC';
  if (/^(DESKTOP|LAPTOP)-([A-Z0-9]{3,4})[A-Z0-9]*$/i.test(name)) {
    const match = name.match(/^(DESKTOP|LAPTOP)-([A-Z0-9]{3,4})/i);
    return `PC-${match[2]}`;
  }
  return name;
}

const LEGACY_GENERIC_NAMES = new Set([
  'PC',
  'main computer',
  'Device',
  'My Device',
  'جهازي',
  'جهاز غير معروف',
  'حاسوب / هاتف',
]);

/**
 * Loads persistent client identity from localStorage safely
 */
export function getInitialClientIdentity(isHostMachine) {
  if (typeof window === 'undefined') {
    return { id: 'temp-id', name: isHostMachine ? 'PC' : 'My Device', visible: true };
  }
  const id = localStorage.getItem('filefly_device_id') || generateUUID();
  localStorage.setItem('filefly_device_id', id);

  let savedName = localStorage.getItem('filefly_device_name');
  const isGenericLegacy = !savedName || (!isHostMachine && LEGACY_GENERIC_NAMES.has(savedName.trim()));

  if (savedName && !isGenericLegacy) {
    const cleanName = shortenDeviceName(savedName);
    if (cleanName !== savedName) {
      savedName = cleanName;
      localStorage.setItem('filefly_device_name', cleanName);
    }
  }

  const name =
    !isHostMachine && isGenericLegacy
      ? getClientDefaultName(id)
      : savedName || (isHostMachine ? 'PC' : getClientDefaultName(id));

  if (name && (!savedName || isGenericLegacy)) {
    localStorage.setItem('filefly_device_name', name);
  }

  const visible = localStorage.getItem('filefly_device_visible') !== 'false';

  return { id, name, visible };
}

/**
 * Filters out current device and deduplicates peers by IP address
 */
export function filterAndDeduplicatePeers(rawPeers, currentMyDevice, hostDevice, isHostMachine) {
  const savedClientId = typeof window !== 'undefined' ? localStorage.getItem('filefly_device_id') : null;
  const savedHostId = typeof window !== 'undefined' ? localStorage.getItem('filefly_host_id') : null;
  const hostId = hostDevice?.id || savedHostId;
  const isCurrentHost = Boolean(isHostMachine || currentMyDevice?.isHost);

  const filtered = (rawPeers || []).filter((p) => {
    if (!p || !p.id) return false;
    if (currentMyDevice?.id && p.id === currentMyDevice.id) return false;
    if (savedClientId && p.id === savedClientId) return false;

    if (isCurrentHost) {
      if (p.isHost || (hostId && p.id === hostId) || p.ip === '127.0.0.1' || p.ip === 'localhost') return false;
    }

    if (!currentMyDevice?.isHost && p.isHost) return true;
    if (!currentMyDevice?.isHost && currentMyDevice?.ip && p.ip === currentMyDevice.ip) return false;
    return true;
  });

  const ipMap = new Map();
  for (const peer of filtered) {
    const existing = ipMap.get(peer.ip);
    if (!existing || (peer.lastSeen || 0) >= (existing.lastSeen || 0)) {
      ipMap.set(peer.ip, peer);
    }
  }

  return Array.from(ipMap.values()).map((p) => ({
    ...p,
    name: shortenDeviceName(p.name),
  }));
}
