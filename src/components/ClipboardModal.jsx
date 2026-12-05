import React, { useState, useEffect } from 'react';
import {
  X,
  Send,
  Copy,
  Check,
  ClipboardPaste,
  ExternalLink,
  MessageSquareText,
  Smartphone,
  Laptop,
  Monitor,
} from 'lucide-react';
import { useFileFly } from '../context/FileFlyContext.jsx';
import { copyTextToClipboard } from '../utils/formatters.js';

function getPeerIcon(os = '') {
  const lower = (os || '').toLowerCase();
  if (lower.includes('ios') || lower.includes('iphone') || lower.includes('ipad') || lower.includes('android')) {
    return Smartphone;
  }
  if (lower.includes('mac') || lower.includes('laptop')) {
    return Laptop;
  }
  return Monitor;
}

function extractValidHttpUrl(rawText = '') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch (_) {}
  return null;
}

export default function ClipboardModal() {
  const {
    clipboardTargetPeer,
    closeClipboardModal,
    sendTextToPeer,
    incomingClipboard,
    dismissIncomingClipboard,
  } = useFileFly();

  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sentSuccess, setSentSuccess] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedIncoming, setCopiedIncoming] = useState(false);

  useEffect(() => {
    if (clipboardTargetPeer) {
      setText('');
      setSending(false);
      setSentSuccess(false);
      setErrorMsg('');
    }
  }, [clipboardTargetPeer]);

  useEffect(() => {
    if (incomingClipboard) {
      setCopiedIncoming(false);
    }
  }, [incomingClipboard?.id]);

  // Close on Escape
  useEffect(() => {
    if (!clipboardTargetPeer && !incomingClipboard) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (incomingClipboard) dismissIncomingClipboard();
        else closeClipboardModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clipboardTargetPeer, incomingClipboard, dismissIncomingClipboard, closeClipboardModal]);

  // ── 1. INCOMING RECEIVED TEXT / LINK MODAL ──
  if (incomingClipboard) {
    const SenderIcon = getPeerIcon(incomingClipboard.sender?.os);
    const directUrl = extractValidHttpUrl(incomingClipboard.text);

    const handleCopyReceived = async () => {
      const ok = await copyTextToClipboard(incomingClipboard.text);
      if (ok) {
        setCopiedIncoming(true);
        setTimeout(() => setCopiedIncoming(false), 2200);
      }
    };

    const handleOpenLink = () => {
      if (!directUrl) return;
      if (typeof window !== 'undefined' && window.fileflyDesktop?.openExternalUrl) {
        window.fileflyDesktop.openExternalUrl(directUrl);
      } else {
        window.open(directUrl, '_blank', 'noopener,noreferrer');
      }
    };

    return (
      <div className="fixed inset-0 z-[105] flex items-center justify-center p-3.5 sm:p-4 bg-slate-950/85 backdrop-blur-md animate-in fade-in duration-200">
        <div
          className="relative w-full max-w-md rounded-2xl sm:rounded-3xl glass-panel p-4 sm:p-6 border border-sky-500/40 shadow-2xl shadow-sky-500/15 animate-in zoom-in-95 duration-200 text-right"
          dir="rtl"
        >
          <button
            type="button"
            onClick={dismissIncomingClipboard}
            className="absolute top-3.5 left-3.5 sm:top-4 sm:left-4 p-1.5 rounded-full bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
            title="إغلاق"
          >
            <X className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-3 mb-3.5 pb-3 border-b border-slate-800/80">
            <div className="w-10 h-10 rounded-2xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
              <MessageSquareText className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1 pl-6">
              <h3 className="text-base font-bold text-white">
                {directUrl ? 'رابط مستلم جديد' : 'نص مستلم جديد'}
              </h3>
              <div className="flex items-center gap-1.5 text-xs text-slate-400 mt-0.5">
                <SenderIcon className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span className="truncate">
                  من: <strong className="text-sky-300">{incomingClipboard.sender?.name || 'جهاز متصل'}</strong>
                </span>
              </div>
            </div>
          </div>

          <div className="mb-4">
            <div
              dir="auto"
              className="w-full max-h-56 overflow-y-auto p-3.5 rounded-2xl bg-slate-900/90 border border-slate-800 text-slate-100 text-xs sm:text-sm whitespace-pre-wrap break-words font-sans leading-relaxed select-text custom-scrollbar"
            >
              {incomingClipboard.text}
            </div>
          </div>

          <div className={`grid ${directUrl ? 'grid-cols-2' : 'grid-cols-1'} gap-2.5`}>
            <button
              type="button"
              onClick={handleCopyReceived}
              className="flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white text-xs sm:text-sm font-bold shadow-md shadow-sky-600/25 transition-all active:scale-95"
            >
              {copiedIncoming ? (
                <>
                  <Check className="w-4 h-4 text-emerald-300" />
                  <span>تم النسخ للحافظة ✓</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  <span>نسخ النص</span>
                </>
              )}
            </button>

            {directUrl && (
              <button
                type="button"
                onClick={handleOpenLink}
                className="flex items-center justify-center gap-1.5 py-2.5 px-4 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs sm:text-sm font-bold transition-all active:scale-95"
              >
                <ExternalLink className="w-4 h-4" />
                <span>فتح الرابط</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── 2. OUTGOING SEND TEXT / LINK MODAL ──
  if (!clipboardTargetPeer) return null;

  const PeerIcon = getPeerIcon(clipboardTargetPeer.os);

  const handlePasteFromClipboard = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const clip = await navigator.clipboard.readText();
        if (clip) {
          setText((prev) => (prev ? `${prev}\n${clip}` : clip));
          setErrorMsg('');
          return;
        }
      } catch (_) {}
    }
    setErrorMsg('اضغط مطولاً داخل المربع واختر "لصق" (أو Ctrl+V)');
  };

  const handleSend = async (e) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setErrorMsg('');
    try {
      await sendTextToPeer(clipboardTargetPeer, trimmed);
      setSentSuccess(true);
      setTimeout(() => {
        closeClipboardModal();
      }, 750);
    } catch (err) {
      setErrorMsg(err?.message || 'تعذر إرسال النص');
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3.5 sm:p-4 bg-slate-950/85 backdrop-blur-md animate-in fade-in duration-200">
      <div
        className="relative w-full max-w-md rounded-2xl sm:rounded-3xl glass-panel p-4 sm:p-6 border border-sky-500/35 shadow-2xl animate-in zoom-in-95 duration-200 text-right"
        dir="rtl"
      >
        <button
          type="button"
          onClick={closeClipboardModal}
          className="absolute top-3.5 left-3.5 sm:top-4 sm:left-4 p-1.5 rounded-full bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
          title="إغلاق"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-3 mb-3.5 pb-3 border-b border-slate-800/80">
          <div className="w-10 h-10 rounded-2xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
            <MessageSquareText className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1 pl-6">
            <h3 className="text-base font-bold text-white">إرسال نص أو رابط فوري</h3>
            <div className="flex items-center gap-1.5 text-xs text-slate-400 mt-0.5">
              <PeerIcon className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="truncate">
                إلى: <strong className="text-emerald-300">{clipboardTargetPeer.name}</strong>
              </span>
            </div>
          </div>
        </div>

        <form onSubmit={handleSend}>
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-xs font-semibold text-slate-300">
              النص أو الرابط المراد مشاركته
            </label>
            {typeof navigator !== 'undefined' && navigator.clipboard?.readText && (
              <button
                type="button"
                onClick={handlePasteFromClipboard}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-sky-300 text-[11px] font-medium border border-slate-700 transition-colors"
              >
                <ClipboardPaste className="w-3 h-3" />
                <span>لصق تلقائي</span>
              </button>
            )}
          </div>

          <textarea
            dir="auto"
            rows={4}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (errorMsg) setErrorMsg('');
            }}
            placeholder="الصق رابطاً أو اكتب رسالة أو كود ليظهر فوراً على شاشة الجهاز الآخر..."
            autoFocus
            maxLength={100000}
            className="w-full p-3 rounded-2xl bg-slate-900 border border-slate-700/80 text-white text-xs sm:text-sm focus:outline-none focus:border-sky-400 transition-colors resize-none custom-scrollbar"
          />

          {errorMsg && (
            <p className="mt-1.5 text-[11px] text-amber-400">{errorMsg}</p>
          )}

          <div className="mt-3.5 grid grid-cols-2 gap-2">
            <button
              type="submit"
              disabled={!text.trim() || sending || sentSuccess}
              className={`flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-white text-xs sm:text-sm font-bold shadow-md transition-all active:scale-95 disabled:opacity-50 disabled:pointer-events-none ${
                sentSuccess
                  ? 'bg-emerald-600 shadow-emerald-600/20'
                  : 'bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 shadow-sky-600/20'
              }`}
            >
              {sentSuccess ? (
                <>
                  <Check className="w-4 h-4" />
                  <span>تم الإرسال ✓</span>
                </>
              ) : (
                <>
                  <Send className="w-4 h-4" />
                  <span>{sending ? 'جاري الإرسال...' : 'إرسال فوري'}</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={closeClipboardModal}
              className="py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs sm:text-sm font-semibold transition-colors"
            >
              إلغاء
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
