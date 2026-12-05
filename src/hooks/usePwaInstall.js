import { useState, useEffect, useCallback } from 'react';

export function usePwaInstall() {
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState(null);
  const [isAppInstalled, setIsAppInstalled] = useState(
    typeof window !== 'undefined' &&
      (Boolean(window.fileflyDesktop) ||
        window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true)
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleBeforeInstallPrompt = (e) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };

    const handleAppInstalled = () => {
      setIsAppInstalled(true);
      setDeferredInstallPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const installPwaApp = useCallback(async () => {
    if (deferredInstallPrompt) {
      try {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          setIsAppInstalled(true);
          setDeferredInstallPrompt(null);
          return true;
        }
      } catch (err) {
        console.warn('[FileFly PWA] Prompt failed:', err);
      }
    }
    return false;
  }, [deferredInstallPrompt]);

  return {
    deferredInstallPrompt,
    isAppInstalled,
    installPwaApp,
  };
}
