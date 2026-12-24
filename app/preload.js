'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  quit: () => ipcRenderer.invoke('app:quit'),
  openExternal: () => ipcRenderer.invoke('app:open-external'),
  dragStart: (x, y) => ipcRenderer.send('window:drag-start', x, y),
  dragMove: (x, y) => ipcRenderer.send('window:drag-move', x, y),
  dragEnd: () => ipcRenderer.send('window:drag-end'),
});
