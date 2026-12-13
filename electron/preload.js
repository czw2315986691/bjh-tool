'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/**
 * 只暴露必要的三件事给界面，渲染层拿不到 Node 能力。
 */
contextBridge.exposeInMainWorld('dsh', {
  pickFile: (opts) => ipcRenderer.invoke('pick-file', opts),
  pickDir: () => ipcRenderer.invoke('pick-dir'),
  pickFiles: (opts) => ipcRenderer.invoke('pick-files', opts),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  embedOpen: (account) => ipcRenderer.invoke('embed-open', { account }),
  embedClose: () => ipcRenderer.invoke('embed-close'),
  embedBounds: (rect) => ipcRenderer.invoke('embed-bounds', rect),
  embedExec: (js) => ipcRenderer.invoke('embed-exec', js),
  embedShot: () => ipcRenderer.invoke('embed-shot'),
  embedUpload: (selector, file) => ipcRenderer.invoke('embed-upload', { selector, file }),
  embedPublish: (payload) => ipcRenderer.invoke('embed-publish', payload),
  bgPublish: (payload) => ipcRenderer.invoke('bg-publish', payload),
  onEmbedProgress: (cb) => {
    const handler = (_e, line) => cb(line);
    ipcRenderer.on('embed-progress', handler);
    return () => ipcRenderer.removeListener('embed-progress', handler);
  },
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
});
