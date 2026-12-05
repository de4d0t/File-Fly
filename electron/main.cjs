const { app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeImage, Tray, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');

const { pathToFileURL } = require('url');

const GITHUB_RELEASES_API = 'https://api.github.com/repos/De4d0t/File-Fly/releases/latest';
const GITHUB_RELEASES_PAGE = 'https://github.com/De4d0t/File-Fly/releases/latest';

function parseSemver(v) {
  const clean = String(v || '0.0.0').replace(/^v/i, '').split('-')[0];
  return clean.split('.').map((n) => parseInt(n, 10) || 0);
}

function isNewerVersion(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

function fetchJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': `FileFly/${app.getVersion()}`,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchJson(res.headers.location, timeoutMs).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', reject);
  });
}

function downloadFileWithProgress(url, destPath, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many redirects'));
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(
      url,
      {
        headers: { 'User-Agent': `FileFly/${app.getVersion()}` },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).href;
          return downloadFileWithProgress(nextUrl, destPath, onProgress, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`فشل تحميل التحديث (HTTP ${res.statusCode})`));
        }

        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let transferred = 0;
        let lastEmit = 0;

        const fileStream = fs.createWriteStream(destPath);
        res.on('data', (chunk) => {
          transferred += chunk.length;
          const now = Date.now();
          if (now - lastEmit >= 150 || (total > 0 && transferred >= total)) {
            lastEmit = now;
            const percentage = total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0;
            onProgress({ stage: 'downloading', percentage, transferred, total });
          }
        });

        res.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close(() => resolve({ destPath, size: transferred }));
        });

        const fail = (err) => {
          try { fileStream.destroy(); } catch (_) {}
          try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
          reject(err);
        };
        res.on('error', fail);
        fileStream.on('error', fail);
      }
    );
    req.setTimeout(30000, () => {
      req.destroy(new Error('انقطع الاتصال أثناء تحميل التحديث'));
    });
    req.on('error', reject);
  });
}

function runProcessAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, ...options });
    let stderr = '';
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `Process exited with code ${code}`));
    });
  });
}

process.on('uncaughtException', (err) => {
  console.error('[Electron Main Uncaught]', err);
});

process.on('unhandledRejection', (err) => {
  console.error('[Electron Main Rejection]', err);
});

// Prevent multiple instances from fighting over port 53316 / mDNS 5353
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else if (!process.argv.includes('--dev') && process.env.ELECTRON_DEV !== '1') {
  // Start background Express/WebSocket server automatically in standalone mode
  try {
    const serverScript = path.join(__dirname, '..', 'server', 'index.js');
    if (fs.existsSync(serverScript)) {
      import(pathToFileURL(serverScript).href).catch((err) => {
        console.warn('[FileFly Backend] Server notice:', err?.message || err);
      });
    }
  } catch (err) {
    console.error('[FileFly Backend] Import failed:', err);
  }
}

// Register standard Windows App ID so Taskbar icon and notifications group properly
if (process.platform === 'win32') {
  app.setAppUserModelId('com.filefly.app');
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let hasShownTrayNotice = false;

function getConfiguredDownloadsDir() {
  try {
    const cfgPath = path.join(require('os').homedir(), '.filefly', 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.downloadsDir && fs.existsSync(cfg.downloadsDir)) {
        return cfg.downloadsDir;
      }
    }
  } catch (_) {}
  return app.getPath('downloads');
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  const icon = getAppIcon();
  if (!icon || icon.isEmpty()) return;

  try {
    const trayIcon = process.platform === 'win32' ? icon.resize({ width: 16, height: 16 }) : icon;
    tray = new Tray(trayIcon);
    tray.setToolTip('FileFly — النقل السريع عبر الشبكة المحلية');

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'إظهار نافذة FileFly',
        click: () => showMainWindow(),
      },
      {
        label: 'فتح مجلد التنزيلات',
        click: () => {
          const dir = getConfiguredDownloadsDir();
          shell.openPath(dir);
        },
      },
      { type: 'separator' },
      {
        label: 'خروج نهائي (إيقاف السيرفر)',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch (err) {
    console.warn('[Electron Tray] Could not create tray:', err.message);
  }
}

function resolveAssetPath(relPath) {
  const packedPath = path.join(__dirname, '..', relPath);
  const unpackedPath = packedPath.replace('app.asar', 'app.asar.unpacked');
  if (unpackedPath !== packedPath && fs.existsSync(unpackedPath)) {
    return unpackedPath;
  }
  return packedPath;
}

function getAppIcon() {
  const icoPath = resolveAssetPath(path.join('public', 'icon.ico'));
  const pngPath = resolveAssetPath(path.join('public', 'icon-512.png'));
  if (fs.existsSync(icoPath)) {
    return nativeImage.createFromPath(icoPath);
  }
  if (fs.existsSync(pngPath)) {
    return nativeImage.createFromPath(pngPath);
  }
  return null;
}

function createWindow() {
  const windowIcon = getAppIcon();

  mainWindow = new BrowserWindow({
    width: 580,
    height: 750,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    frame: false,
    icon: windowIcon,
    titleBarStyle: 'hidden',
    backgroundColor: '#020617',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
    show: false,
  });

  if (windowIcon && !windowIcon.isEmpty()) {
    mainWindow.setIcon(windowIcon);
  }

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.warn(`[LOAD FAILED] Code ${errorCode}: ${errorDescription} (${validatedURL})`);
  });

  // Always open external links / window.open popups in the user's default OS browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  // By default, load production server on port 53316. Load Vite 5173 when in dev mode
  const isViteDev =
    process.env.VITE_DEV === '1' ||
    process.env.ELECTRON_DEV === '1' ||
    process.argv.includes('--dev');
  const startUrl = isViteDev ? 'http://localhost:5173' : 'http://localhost:53316';

  const loadApp = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.loadURL(startUrl).catch(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        setTimeout(loadApp, 400);
      }
    });
  };
  loadApp();

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      if (!hasShownTrayNotice && Notification.isSupported()) {
        hasShownTrayNotice = true;
        const notif = new Notification({
          title: 'FileFly يعمل في الخلفية',
          body: 'التطبيق جاهز في شريط المهام بجانب الساعة لاستقبال الملفات في أي وقت.',
        });
        notif.on('click', () => showMainWindow());
        notif.show();
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Window control IPC handlers
ipcMain.on('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window:reveal', () => {
  showMainWindow();
});

ipcMain.on('window:close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.on('window:quit', () => {
  isQuitting = true;
  app.quit();
});

// File picker dialogs
ipcMain.handle('dialog:openFile', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
  });
  return result.filePaths;
});

ipcMain.handle('dialog:openFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });
  return result.filePaths;
});

// File and Folder OS integrations
ipcMain.handle('shell:openFile', async (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    return await shell.openPath(filePath);
  }
  return 'File not found';
});

ipcMain.handle('shell:showInFolder', async (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      if (fs.statSync(filePath).isDirectory()) {
        await shell.openPath(filePath);
      } else {
        shell.showItemInFolder(filePath);
      }
      return true;
    } catch (_) {
      return false;
    }
  }
  return false;
});

const os = require('os');

// Native File Drag & Drop to Windows Desktop / Explorer
ipcMain.on('ondragstart', (event, filePath) => {
  let targetPath = filePath;
  const downloadsDir = app.getPath('downloads');

  if (!targetPath || !fs.existsSync(targetPath)) {
    const base = path.basename(filePath || '');
    const inFolder = path.join(downloadsDir, 'FileFly', base);
    const inDownloads = path.join(downloadsDir, base);

    let customDir = null;
    try {
      const cfgPath = path.join(os.homedir(), '.filefly', 'config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg.downloadsDir) customDir = cfg.downloadsDir;
      }
    } catch (_) {}

    if (fs.existsSync(inFolder)) {
      targetPath = inFolder;
    } else if (fs.existsSync(inDownloads)) {
      targetPath = inDownloads;
    } else if (customDir && fs.existsSync(path.join(customDir, base))) {
      targetPath = path.join(customDir, base);
    } else if (customDir && fs.existsSync(path.join(customDir, 'FileFly', base))) {
      targetPath = path.join(customDir, 'FileFly', base);
    } else if (fs.existsSync(path.join(os.homedir(), 'Desktop', base))) {
      targetPath = path.join(os.homedir(), 'Desktop', base);
    }
  }

  if (targetPath && fs.existsSync(targetPath)) {
    let dragIcon = getAppIcon() || nativeImage.createEmpty();

    if (dragIcon && !dragIcon.isEmpty()) {
      try {
        dragIcon = dragIcon.resize({ width: 48, height: 48 });
      } catch (_) {}
    }

    try {
      event.sender.startDrag({
        file: path.resolve(targetPath),
        icon: dragIcon,
      });
    } catch (err) {
      console.warn('[Electron Drag Error]:', err.message);
    }
  }
});

// System Notifications
ipcMain.on('notify', (event, { title, body, revealOnClick = true }) => {
  if (Notification.isSupported()) {
    const notif = new Notification({ title, body });
    if (revealOnClick) {
      notif.on('click', () => showMainWindow());
    }
    notif.show();
  }
});

// Safe external URL opener (HTTPS/HTTP only)
ipcMain.handle('shell:openExternal', async (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    await shell.openExternal(url);
    return true;
  }
  return false;
});

// Check GitHub Releases for a newer FileFly version
ipcMain.handle('updater:check', async () => {
  const currentVersion = app.getVersion();
  try {
    const release = await fetchJson(GITHUB_RELEASES_API, 7000);
    const latestVersion = String(release.tag_name || '').replace(/^v/i, '').trim();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const zipAsset =
      assets.find((a) => String(a.name || '').toLowerCase() === 'filefly.zip') ||
      assets.find((a) => String(a.name || '').toLowerCase().endsWith('.zip'));

    const available = Boolean(latestVersion && zipAsset?.browser_download_url && isNewerVersion(latestVersion, currentVersion));

    return {
      ok: true,
      available,
      currentVersion,
      latestVersion: latestVersion || currentVersion,
      downloadUrl: zipAsset?.browser_download_url || null,
      assetName: zipAsset?.name || 'FileFly.zip',
      assetSize: zipAsset?.size || 0,
      releaseUrl: release.html_url || GITHUB_RELEASES_PAGE,
      releaseNotes: release.body || '',
      publishedAt: release.published_at || null,
    };
  } catch (err) {
    return {
      ok: false,
      offline: true,
      available: false,
      currentVersion,
      error: err?.message || 'Unable to check for updates',
    };
  }
});

// Download FileFly.zip and apply portable self-update automatically
let isUpdating = false;
ipcMain.handle('updater:install', async (_event, payload = {}) => {
  if (isUpdating) return { ok: false, error: 'التحديث قيد التنفيذ بالفعل' };
  const downloadUrl = payload?.downloadUrl;
  const latestVersion = String(payload?.version || '').replace(/[^0-9a-zA-Z.-]/g, '') || 'latest';

  if (typeof downloadUrl !== 'string' || !/^https:\/\/github\.com\/De4d0t\/File-Fly\//i.test(downloadUrl)) {
    return { ok: false, error: 'رابط التحديث غير صالح' };
  }

  isUpdating = true;
  const emitProgress = (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater:progress', data);
    }
  };

  try {
    const updateRoot = path.join(os.tmpdir(), 'filefly-update');
    if (fs.existsSync(updateRoot)) {
      fs.rmSync(updateRoot, { recursive: true, force: true });
    }
    fs.mkdirSync(updateRoot, { recursive: true });

    const zipPath = path.join(updateRoot, `FileFly-${latestVersion}.zip`);
    emitProgress({ stage: 'downloading', percentage: 0, transferred: 0, total: 0 });
    await downloadFileWithProgress(downloadUrl, zipPath, emitProgress);

    // In dev mode (not packaged), save to Downloads and reveal safely without touching node_modules/electron
    if (!app.isPackaged) {
      const downloadsCopy = path.join(app.getPath('downloads'), `FileFly-v${latestVersion}.zip`);
      fs.copyFileSync(zipPath, downloadsCopy);
      emitProgress({ stage: 'dev_downloaded', percentage: 100, savedPath: downloadsCopy });
      shell.showItemInFolder(downloadsCopy);
      isUpdating = false;
      return { ok: true, devMode: true, savedPath: downloadsCopy };
    }

    // Packaged portable Windows app: extract and atomically swap files after exit
    emitProgress({ stage: 'extracting', percentage: 100 });
    const extractDir = path.join(updateRoot, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });

    await runProcessAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'Expand-Archive -LiteralPath $env:FF_ZIP -DestinationPath $env:FF_DEST -Force',
    ], {
      env: { ...process.env, FF_ZIP: zipPath, FF_DEST: extractDir },
    });

    // Locate extracted app root (supports both FileFly/FileFly.exe and flat FileFly.exe)
    let sourceDir = extractDir;
    const nestedDir = path.join(extractDir, 'FileFly');
    if (fs.existsSync(path.join(nestedDir, 'FileFly.exe'))) {
      sourceDir = nestedDir;
    } else if (!fs.existsSync(path.join(extractDir, 'FileFly.exe'))) {
      throw new Error('لم يتم العثور على FileFly.exe داخل حزمة التحديث');
    }

    const installDir = path.dirname(process.execPath);
    const applyScriptPath = path.join(updateRoot, 'apply-update.ps1');
    const psScript = [
      'param([int]$OldPid, [string]$SourceDir, [string]$InstallDir, [string]$CleanupDir)',
      'try { Wait-Process -Id $OldPid -Timeout 20 -ErrorAction SilentlyContinue } catch {}',
      'Start-Sleep -Milliseconds 900',
      'for ($i = 0; $i -lt 5; $i++) {',
      '  try {',
      '    Copy-Item -Path (Join-Path $SourceDir "*") -Destination $InstallDir -Recurse -Force -ErrorAction Stop',
      '    break',
      '  } catch {',
      '    Start-Sleep -Milliseconds 800',
      '  }',
      '}',
      '$exePath = Join-Path $InstallDir "FileFly.exe"',
      'if (Test-Path $exePath) { Start-Process -FilePath $exePath }',
      'Start-Sleep -Seconds 2',
      'try { Remove-Item -LiteralPath $CleanupDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    ].join('\r\n');

    fs.writeFileSync(applyScriptPath, psScript, 'utf8');

    emitProgress({ stage: 'restarting', percentage: 100 });

    const updaterProc = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        applyScriptPath,
        '-OldPid',
        String(process.pid),
        '-SourceDir',
        sourceDir,
        '-InstallDir',
        installDir,
        '-CleanupDir',
        updateRoot,
      ],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    updaterProc.unref();

    setTimeout(() => {
      isQuitting = true;
      app.quit();
    }, 600);

    return { ok: true, restarting: true };
  } catch (err) {
    isUpdating = false;
    emitProgress({ stage: 'error', error: err?.message || 'فشل التحديث' });
    return { ok: false, error: err?.message || 'فشل التحديث' };
  }
});

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    try {
      if (typeof globalThis.__fileflyShutdown === 'function') {
        globalThis.__fileflyShutdown();
      }
    } catch (_) {}
  });

  app.whenReady().then(() => {
    createTray();
    createWindow();

    app.on('activate', () => {
      showMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
