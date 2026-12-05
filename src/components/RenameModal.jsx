import React, { useState, useEffect } from 'react';
import { Edit3, X, Check, FolderOpen, FolderCog, Power } from 'lucide-react';
import { useFileFly } from '../context/FileFlyContext.jsx';

export default function RenameModal() {
  const {
    isRenameModalOpen,
    setIsRenameModalOpen,
    myDevice,
    isHostMachine,
    updateDeviceName,
    updateDownloadsDir,
    openFolder,
  } = useFileFly();
  const [name, setName] = useState('');
  const [downloadsDir, setDownloadsDir] = useState('');
  const [dirError, setDirError] = useState('');
  const [savingDir, setSavingDir] = useState(false);

  const isDesktopApp = typeof window !== 'undefined' && Boolean(window.fileflyDesktop);

  // Populate fields only when modal opens so background myDevice updates never overwrite user typing
  useEffect(() => {
    if (isRenameModalOpen) {
      setName(myDevice?.name || '');
      setDownloadsDir(myDevice?.downloadsDir || '');
      setDirError('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRenameModalOpen]);

  // Close on Escape key
  useEffect(() => {
    if (!isRenameModalOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setIsRenameModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRenameModalOpen, setIsRenameModalOpen]);

  if (!isRenameModalOpen) return null;

  const handleBrowseFolder = async () => {
    if (!window.fileflyDesktop?.openFolderDialog) return;
    setDirError('');
    try {
      const selected = await window.fileflyDesktop.openFolderDialog();
      if (Array.isArray(selected) && selected[0]) {
        setSavingDir(true);
        const res = await updateDownloadsDir(selected[0]);
        setSavingDir(false);
        if (res?.ok) {
          setDownloadsDir(res.downloadsDir);
        } else {
          setDirError(res?.error || 'تعذر حفظ مسار المجلد');
        }
      }
    } catch (_) {
      setSavingDir(false);
      setDirError('تعذر فتح نافذة اختيار المجلد');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setDirError('');
    if (isHostMachine && downloadsDir.trim() && downloadsDir.trim() !== (myDevice?.downloadsDir || '')) {
      setSavingDir(true);
      const res = await updateDownloadsDir(downloadsDir.trim());
      setSavingDir(false);
      if (!res?.ok) {
        setDirError(res?.error || 'مسار المجلد غير صالح');
        return;
      }
    }
    if (name.trim()) {
      updateDeviceName(name.trim());
      setIsRenameModalOpen(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/85 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) setIsRenameModalOpen(false);
      }}
    >
      <div className="relative w-full max-w-sm rounded-2xl sm:rounded-3xl glass-panel p-5 sm:p-6 border border-sky-500/30 shadow-2xl animate-in fade-in zoom-in-95 duration-200 text-right" dir="rtl">
        <button
          onClick={() => setIsRenameModalOpen(false)}
          className="absolute top-3.5 left-3.5 sm:top-4 sm:left-4 p-1.5 sm:p-2 rounded-full bg-slate-800 text-slate-400 hover:text-white transition-colors"
          title="إغلاق"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-2xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
            <Edit3 className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-bold text-white">إعدادات الجهاز</h3>
            <p className="text-[11px] text-slate-400">تخصيص اسم جهازك{isHostMachine ? ' ومجلد حفظ الملفات' : ''}</p>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="mb-4">
            <label htmlFor="filefly-device-name" className="block text-xs font-semibold text-slate-300 mb-1.5">
              اسم جهازك على الشبكة
            </label>
            <input
              id="filefly-device-name"
              name="deviceName"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="مثال: كمبيوتر أحمد، لابتوب العمل..."
              autoFocus
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-sm focus:outline-none focus:border-sky-400 transition-colors"
            />
          </div>

          {isHostMachine && (
            <div className="mb-4">
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="filefly-downloads-dir" className="block text-xs font-semibold text-slate-300">
                  مجلد حفظ الملفات المستلمة
                </label>
                {openFolder && (
                  <button
                    type="button"
                    onClick={() => openFolder({ savedPath: downloadsDir })}
                    className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 transition-colors"
                    title="فتح المجلد الحالي في المستكشف"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>فتح المجلد</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <input
                  id="filefly-downloads-dir"
                  name="downloadsDir"
                  type="text"
                  dir="ltr"
                  value={downloadsDir}
                  onChange={(e) => {
                    setDownloadsDir(e.target.value);
                    setDirError('');
                  }}
                  placeholder="C:\Users\...\Downloads"
                  readOnly={isDesktopApp}
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700/80 text-slate-200 text-xs font-mono truncate focus:outline-none focus:border-sky-400 transition-colors"
                />
                {isDesktopApp && (
                  <button
                    type="button"
                    onClick={handleBrowseFolder}
                    disabled={savingDir}
                    className="inline-flex items-center gap-1 px-2.5 py-2 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-xs font-semibold shrink-0 transition-all active:scale-95"
                    title="اختيار مجلد آخر"
                  >
                    <FolderCog className="w-3.5 h-3.5" />
                    <span>تغيير</span>
                  </button>
                )}
              </div>

              {dirError && (
                <p className="mt-1.5 text-[11px] text-rose-400">{dirError}</p>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="submit"
              disabled={savingDir}
              className="flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold shadow-md shadow-sky-600/20 transition-all active:scale-95"
            >
              <Check className="w-4 h-4" />
              <span>حفظ الإعدادات</span>
            </button>

            <button
              type="button"
              onClick={() => setIsRenameModalOpen(false)}
              className="py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold transition-colors"
            >
              إلغاء
            </button>
          </div>

          {isDesktopApp && window.fileflyDesktop?.quitApp && (
            <button
              type="button"
              onClick={() => window.fileflyDesktop.quitApp()}
              className="mt-3 w-full flex items-center justify-center gap-1.5 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] font-semibold transition-colors"
              title="إغلاق التطبيق وإيقاف السيرفر المحلي نهائياً"
            >
              <Power className="w-3.5 h-3.5" />
              <span>خروج نهائي وإيقاف السيرفر</span>
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
