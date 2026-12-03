import { app, BrowserWindow, ipcMain, session, shell, systemPreferences, dialog } from 'electron';
import { join } from 'path';
import { registerFsHandlers } from './ipc/fs.handler';
import { registerGitHandlers } from './ipc/git.handler';
import { startPolling, stopPolling } from './core/git.service';
import { startBackend, stopBackend } from './core/child-process';

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception in main process:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection in main process:', reason);
});

let mainWindow: BrowserWindow | null = null;
let currentWorkspaceCwd: string = process.cwd();

function createWindow(apiPort: number): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    backgroundColor: '#0d1015',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 12, y: 12 },
    ...(process.platform === 'win32'
      ? {
          titleBarOverlay: {
            color: '#0d101500',
            symbolColor: '#8996a6',
            height: 36,
          },
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?apiPort=${apiPort}`);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { apiPort: String(apiPort) },
    });
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => {
    stopPolling();
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

app.whenReady().then(async () => {
  const apiPort = await startBackend();

  mainWindow = createWindow(apiPort);

  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (!mainWindow || webContents !== mainWindow.webContents || !details.isMainFrame) {
      return false;
    }
    if (permission === 'clipboard-sanitized-write') return true;
    return permission === 'media' && details.mediaType === 'audio';
  });

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (!mainWindow || webContents !== mainWindow.webContents || !details.isMainFrame) {
        callback(false);
        return;
      }
      if (permission === 'clipboard-sanitized-write') {
        callback(true);
        return;
      }
      if (permission !== 'media') {
        callback(false);
        return;
      }
      const types =
        'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
      callback(types.length > 0 && types.every((t) => t === 'audio'));
    }
  );

  ipcMain.handle('media:ensureMicrophoneAccess', async () => {
    if (process.platform === 'win32') {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      return { granted: status === 'granted', status };
    }
    if (process.platform !== 'darwin') {
      return { granted: true, status: 'granted' };
    }
    const status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'granted') {
      return { granted: true, status };
    }
    if (status === 'not-determined') {
      const granted = await systemPreferences.askForMediaAccess('microphone');
      return { granted, status: granted ? 'granted' : 'denied' };
    }
    return { granted: false, status };
  });

  ipcMain.handle('ping', () => 'pong');

  ipcMain.handle('project:openFolderDialog', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  // Renderer notifies main process of workspace cwd changes
  ipcMain.on('workspace:setCwd', (_e, cwd: string) => {
    currentWorkspaceCwd = cwd;
  });

  // Theme sync: update window background and title bar overlay
  const themeColors = {
    dark: { bg: '#0d1015', overlay: '#0d101500', symbol: '#8996a6' },
    light: { bg: '#f3f6f8', overlay: '#f3f6f800', symbol: '#687580' },
    paper: { bg: '#f5f0e8', overlay: '#f5f0e800', symbol: '#7a7872' },
  };

  ipcMain.on('theme:change', (_e, theme: string) => {
    if (!mainWindow) return;
    const c = themeColors[theme as keyof typeof themeColors];
    if (!c) return;

    mainWindow.setBackgroundColor(c.bg);

    if (process.platform === 'win32') {
      mainWindow.setTitleBarOverlay({
        color: c.overlay,
        symbolColor: c.symbol,
      });
    }
  });

  registerFsHandlers();
  registerGitHandlers();

  // Git polling uses the workspace cwd from renderer
  startPolling(mainWindow, () => currentWorkspaceCwd);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(apiPort);
    }
  });
});

app.on('window-all-closed', () => {
  stopPolling();
  stopBackend();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
