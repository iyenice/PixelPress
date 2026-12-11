'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  pathFor: (file) => webUtils.getPathForFile(file),
  expand: (paths) => ipcRenderer.invoke('expand', paths),
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  pickFolderInput: () => ipcRenderer.invoke('pick-folder-input'),
  pickOutput: () => ipcRenderer.invoke('pick-output'),
  compress: (payload) => ipcRenderer.invoke('compress', payload),
  cancel: () => ipcRenderer.invoke('cancel'),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  open: (p) => ipcRenderer.invoke('open', p),
  cpuCount: () => ipcRenderer.invoke('cpu-count'),
  analyze: (payload) => ipcRenderer.invoke('analyze', payload),
  saveCandidate: (payload) => ipcRenderer.invoke('save-candidate', payload),
  dropSession: (id) => ipcRenderer.invoke('drop-session', id),
  undoInfo: () => ipcRenderer.invoke('undo-info'),
  undoLast: () => ipcRenderer.invoke('undo-last'),
  onAnalyzeProgress: (cb) => ipcRenderer.on('analyze-progress', (_e, d) => cb(d)),
  onProgress: (cb) => ipcRenderer.on('progress', (_e, d) => cb(d)),
});
