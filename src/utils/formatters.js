/**
 * Formats byte size into human readable string (KB, MB, GB, TB)
 */
export function formatBytes(bytes, decimals = 2) {
  if (!bytes || bytes === 0) return '0 Bytes';

  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const idx = Math.min(i, sizes.length - 1);

  return parseFloat((bytes / Math.pow(k, idx)).toFixed(dm)) + ' ' + sizes[idx];
}

/**
 * Formats transfer speed in bytes per second to human readable MB/s or KB/s
 */
export function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
  if (bytesPerSec < 1024 * 1024) {
    return (bytesPerSec / 1024).toFixed(1) + ' KB/s';
  }
  return (bytesPerSec / (1024 * 1024)).toFixed(1) + ' MB/s';
}

/**
 * Formats seconds into MM:SS format
 */
export function formatDuration(seconds) {
  if (!seconds || isNaN(seconds) || seconds <= 0) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Calculates estimated time remaining (ETA)
 */
export function calculateETA(remainingBytes, speedBps) {
  if (!speedBps || speedBps <= 0 || !remainingBytes || remainingBytes <= 0) {
    return '--';
  }
  const seconds = remainingBytes / speedBps;
  if (seconds < 60) {
    return `${Math.ceil(seconds)} ثانية`;
  }
  return formatDuration(seconds);
}

/**
 * Returns badge color and file classification
 */
export function getFileTypeCategory(filename = '') {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) {
    return { type: 'image', label: 'صورة', color: 'text-amber-400 bg-amber-400/10 border-amber-400/20' };
  }
  if (['mp4', 'mkv', 'avi', 'mov', 'webm', 'wmv'].includes(ext)) {
    return { type: 'video', label: 'فيديو', color: 'text-purple-400 bg-purple-400/10 border-purple-400/20' };
  }
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'].includes(ext)) {
    return { type: 'audio', label: 'صوت', color: 'text-pink-400 bg-pink-400/10 border-pink-400/20' };
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
    return { type: 'archive', label: 'أرشيف', color: 'text-yellow-400 bg-yellow-400/10 border-yellow-400/20' };
  }
  if (['pdf', 'doc', 'docx', 'txt', 'epub', 'xlsx', 'pptx'].includes(ext)) {
    return { type: 'document', label: 'مستند', color: 'text-blue-400 bg-blue-400/10 border-blue-400/20' };
  }
  if (['exe', 'msi', 'apk', 'dmg', 'deb'].includes(ext)) {
    return { type: 'app', label: 'برنامج', color: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/20' };
  }

  return { type: 'other', label: 'ملف', color: 'text-slate-400 bg-slate-400/10 border-slate-400/20' };
}

/**
 * Formats timestamp to full date and time string in format: YYYY-M-D | 12:14 am
 */
export function formatHistoryDateTime(timestamp) {
  if (!timestamp) return '--';
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return '--';
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const time = d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).toLowerCase();

  return `${year}-${month}-${day} | ${time}`;
}

/**
 * Universal safe UUID generator that works across all browsers & HTTP contexts
 */
export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    try {
      return crypto.randomUUID();
    } catch (e) {}
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Universal clipboard copy helper with HTTP / non-secure context fallback for LAN mobile browsers
 */
export async function copyTextToClipboard(text) {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      // Fall through to execCommand fallback on HTTP LAN addresses
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return Boolean(ok);
    } catch (_) {}
  }
  return false;
}

