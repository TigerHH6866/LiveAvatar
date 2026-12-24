'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, session, screen, shell } = require('electron');
const { createServer } = require('./server');

// 桌宠需要自动播报，不能等用户手势才允许 AudioContext 播放
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let backend = null;
let dragOrigin = null;

function isPackagedBuild() {
  return !fs.existsSync(path.join(__dirname, 'resources', 'web', 'client', 'app.js'));
}

function webRootDir() {
  const dev = path.join(__dirname, 'resources', 'web');
  if (fs.existsSync(path.join(dev, 'client', 'app.js'))) return dev;
  return path.join(process.resourcesPath, 'web');
}

// 打包版使用独立的用户数据目录，避免与开发环境的设置/密钥混用
if (isPackagedBuild()) {
  app.setPath('userData', path.join(app.getPath('appData'), 'LiveAvatar'));
}

// Windows 小数缩放（如 125%）下，窗口位置落在非整数物理像素会让 setPosition
// 每次把窗口撑大 1~2px；对齐到物理像素网格可避免尺寸漂移。
function physicalAlignStep(scale) {
  for (let step = 1; step <= 8; step += 1) {
    const scaled = step * scale;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6) return step;
  }
  return 1;
}

function alignToPhysicalPixel(x, y) {
  const target = { x: Math.round(x), y: Math.round(y) };
  const display = screen.getDisplayNearestPoint(target);
  const step = physicalAlignStep(display.scaleFactor || 1);
  return {
    x: Math.round(target.x / step) * step,
    y: Math.round(target.y / step) * step,
  };
}

async function createWindow() {
  const webRoot = webRootDir();
  const appDir = __dirname;
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  backend = createServer({ webRoot, appDir, settingsPath, packaged: isPackagedBuild() });
  const port = await backend.listen();

  mainWindow = new BrowserWindow({
    width: 512,
    height: 512,
    minWidth: 320,
    minHeight: 320,
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  mainWindow.setMenu(null);
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media');
    });
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media');

    ipcMain.handle('settings:get', () => backend.settingsStore.load());
    ipcMain.handle('settings:save', (_event, settings) => backend.settingsStore.save(settings));
    ipcMain.handle('app:quit', () => {
      app.quit();
    });
    ipcMain.handle('app:open-external', () => shell.openExternal('https://liveavatar.daihuajun.cn/'));

    // 无边框窗口拖动：由渲染层转发鼠标屏幕坐标，主进程负责移动窗口
    ipcMain.on('window:drag-start', (_event, startX, startY) => {
      if (!mainWindow) return;
      const [x, y] = mainWindow.getPosition();
      dragOrigin = { x, y, startX, startY };
    });
    ipcMain.on('window:drag-move', (_event, curX, curY) => {
      if (!mainWindow || !dragOrigin) return;
      const x = dragOrigin.x + curX - dragOrigin.startX;
      const y = dragOrigin.y + curY - dragOrigin.startY;
      const pos = alignToPhysicalPixel(x, y);
      mainWindow.setPosition(pos.x, pos.y);
    });
    ipcMain.on('window:drag-end', () => {
      dragOrigin = null;
    });

    await createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (backend) backend.close();
  });
}
