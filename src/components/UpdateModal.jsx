import React, { useEffect, useState } from 'react';
import {
  X,
  DownloadCloud,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  ExternalLink,
  Loader2,
} from 'lucide-react';
import { formatBytes } from '../utils/formatters.js';

export default function UpdateModal({
  isOpen,
  onClose,
  updateInfo,
  checking,
  onRecheck,
}) {
  const [progress, setProgress] = useState(null);
  const [installing, setInstalling] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);

  useEffect(() => {
    if (!isOpen) {
      setErrorMsg(null);
      if (!installing) setProgress(null);
    }
  }, [isOpen, installing]);

  useEffect(() => {
    if (!window.fileflyDesktop?.onUpdateProgress) return;
    return window.fileflyDesktop.onUpdateProgress((data) => {
      setProgress(data);
      if (data?.stage === 'error') {
        setInstalling(false);
        setErrorMsg(data.error || 'حدث خطأ أثناء التحديث');
      } else if (data?.stage === 'dev_downloaded') {
        setInstalling(false);
      }
    });
  }, []);

  if (!isOpen) return null;

  const isAvailable = Boolean(updateInfo?.available && updateInfo?.downloadUrl);
  const isOffline = Boolean(updateInfo && !updateInfo.ok);

  const handleStartUpdate = async () => {
    if (!window.fileflyDesktop?.downloadAndInstallUpdate || !updateInfo?.downloadUrl) return;
    setErrorMsg(null);
    setInstalling(true);
    setProgress({ stage: 'downloading', percentage: 0, transferred: 0, total: updateInfo.assetSize || 0 });

    const res = await window.fileflyDesktop.downloadAndInstallUpdate({
      downloadUrl: updateInfo.downloadUrl,
      version: updateInfo.latestVersion,
    });

    if (!res?.ok) {
      setInstalling(false);
      setErrorMsg(res?.error || 'تعذر إكمال التحديث');
    }
  };

  const getStageLabel = () => {
    if (!progress) return '';
    if (progress.stage === 'downloading') return 'جاري تحميل التحديث...';
    if (progress.stage === 'extracting') return 'جاري فك الضغط وتجهيز الملفات...';
    if (progress.stage === 'restarting') return 'تم التجهيز! جاري التحديث وإعادة تشغيل FileFly...';
    if (progress.stage === 'dev_downloaded') return 'تم حفظ ملف التحديث في مجلد التنزيلات (وضع التطوير).';
    return '';
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-3.5 sm:p-4 bg-slate-950/85 backdrop-blur-md animate-in fade-in duration-200">
      <div
        className="relative w-full max-w-sm rounded-2xl sm:rounded-3xl glass-panel p-5 sm:p-6 border border-sky-500/30 shadow-2xl animate-in zoom-in-95 duration-200 text-right"
        dir="rtl"
      >
        {/* Close Button */}
        {!installing && (
          <button
            onClick={onClose}
            className="absolute top-3.5 left-3.5 p-1.5 rounded-full bg-slate-800/80 text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
            title="إغلاق"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Header */}
        <div className="flex items-center gap-3 mb-4 pb-3 border-b border-slate-800/80">
          <div className="w-10 h-10 rounded-2xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
            <Sparkles className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-bold text-white">تحديث تطبيق FileFly</h3>
            <p className="text-[11px] text-slate-400">
              التحديث المباشر من GitHub Releases بدون الدخول للموقع
            </p>
          </div>
        </div>

        {/* Body States */}
        {checking ? (
          <div className="py-8 flex flex-col items-center justify-center text-center gap-3">
            <Loader2 className="w-8 h-8 text-sky-400 animate-spin" />
            <p className="text-xs font-medium text-slate-300">جاري التحقق من وجود تحديثات جديدة...</p>
          </div>
        ) : installing || progress?.stage === 'restarting' ? (
          <div className="py-3 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-sky-300 flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>{getStageLabel()}</span>
              </span>
              <span className="font-mono font-bold text-white" dir="ltr">
                {progress?.percentage ?? 0}%
              </span>
            </div>

            <div className="w-full h-2.5 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
              <div
                className="h-full bg-gradient-to-r from-sky-500 via-cyan-400 to-emerald-400 transition-all duration-200 rounded-full"
                style={{ width: `${progress?.percentage ?? 0}%` }}
              />
            </div>

            {progress?.stage === 'downloading' && (progress?.total > 0 || progress?.transferred > 0) && (
              <div className="flex items-center justify-between text-[11px] font-mono text-slate-400" dir="ltr">
                <span>{formatBytes(progress.transferred)}</span>
                <span>{progress.total > 0 ? formatBytes(progress.total) : '...'}</span>
              </div>
            )}

            <p className="text-[11px] text-slate-400 text-center pt-1">
              يرجى عدم إغلاق التطبيق، سيعيد التشغيل تلقائياً بعد اكتمال التحديث.
            </p>
          </div>
        ) : isOffline ? (
          <div className="py-4 text-center space-y-3">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-bold text-white mb-1">لا يوجد اتصال بالإنترنت</p>
              <p className="text-xs text-slate-400 leading-relaxed">
                يعمل FileFly محلياً بدون إنترنت بشكل طبيعي. للتحقق من التحديثات تأكد من اتصالك بالإنترنت ثم حاول مجدداً.
              </p>
            </div>
            <button
              type="button"
              onClick={onRecheck}
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold border border-slate-700 transition-colors flex items-center justify-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>إعادة التحقق</span>
            </button>
          </div>
        ) : isAvailable ? (
          <div className="space-y-3.5">
            <div className="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between text-xs">
              <span className="text-emerald-300 font-semibold">يتوفر إصدار جديد!</span>
              <span className="font-mono font-bold text-white bg-slate-900/80 px-2.5 py-1 rounded-lg border border-emerald-500/30" dir="ltr">
                v{updateInfo.currentVersion} → v{updateInfo.latestVersion}
              </span>
            </div>

            {updateInfo.assetSize > 0 && (
              <div className="flex items-center justify-between text-xs text-slate-400 px-1">
                <span>حجم حزمة التحديث ({updateInfo.assetName}):</span>
                <span className="font-mono text-slate-200 font-semibold" dir="ltr">
                  {formatBytes(updateInfo.assetSize)}
                </span>
              </div>
            )}

            {updateInfo.releaseNotes && (
              <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 max-h-28 overflow-y-auto text-[11px] text-slate-300 whitespace-pre-line leading-relaxed custom-scrollbar">
                {updateInfo.releaseNotes}
              </div>
            )}

            {errorMsg && (
              <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">
                {errorMsg}
              </div>
            )}

            <button
              type="button"
              onClick={handleStartUpdate}
              className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-500 hover:to-teal-400 text-white font-bold text-xs shadow-lg shadow-emerald-600/25 transition-all active:scale-95 flex items-center justify-center gap-2"
            >
              <DownloadCloud className="w-4 h-4" />
              <span>تحميل وتحديث الآن تلقائياً</span>
            </button>

            {updateInfo.releaseUrl && (
              <button
                type="button"
                onClick={() => window.fileflyDesktop?.openExternalUrl?.(updateInfo.releaseUrl)}
                className="w-full py-2 rounded-xl bg-slate-900/70 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800 text-[11px] font-medium transition-colors flex items-center justify-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>عرض تفاصيل الإصدار على GitHub</span>
              </button>
            )}
          </div>
        ) : (
          <div className="py-4 text-center space-y-3">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-bold text-white mb-1">أنت تستخدم أحدث إصدار</p>
              <p className="text-xs text-slate-400 font-mono" dir="ltr">
                FileFly v{updateInfo?.currentVersion || '1.0.0'}
              </p>
            </div>
            <button
              type="button"
              onClick={onRecheck}
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition-colors flex items-center justify-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>التحقق مجدداً</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
