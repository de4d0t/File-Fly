const { app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const { pathToFileURL } = require('url');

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
} else {
  // Start background Express/WebSocket server automatically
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

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Window control IPC handlers
ipcMain.on('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window:maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.on('window:close', () => {
  if (mainWindow) mainWindow.close();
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
    shell.showItemInFolder(filePath);
    return true;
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
ipcMain.on('notify', (event, { title, body }) => {
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  }
});

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
