'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const listener = (_e, d) => cb(d);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  pathFor: (file) => {
    try { return file ? webUtils.getPathForFile(file) : ''; } catch { return ''; }
  },
  expand: (paths) => ipcRenderer.invoke('expand', Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0) : []),
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  pickFolderInput: () => ipcRenderer.invoke('pick-folder-input'),
  pickOutput: () => ipcRenderer.invoke('pick-output'),
  compress: (payload) => ipcRenderer.invoke('compress', payload && typeof payload === 'object' ? payload : {}),
  cancel: () => ipcRenderer.invoke('cancel'),
  reveal: (p) => (typeof p === 'string' && p ? ipcRenderer.invoke('reveal', p) : Promise.resolve()),
  open: (p) => (typeof p === 'string' && p ? ipcRenderer.invoke('open', p) : Promise.resolve('')),
  cpuCount: () => ipcRenderer.invoke('cpu-count'),
  analyze: (payload) => ipcRenderer.invoke('analyze', payload && typeof payload === 'object' ? payload : {}),
  saveCandidate: (payload) => ipcRenderer.invoke('save-candidate', payload && typeof payload === 'object' ? payload : {}),
  dropSession: (id) => (id != null ? ipcRenderer.invoke('drop-session', id) : Promise.resolve()),
  undoInfo: () => ipcRenderer.invoke('undo-info'),
  undoLast: () => ipcRenderer.invoke('undo-last'),
  aboutInfo: () => ipcRenderer.invoke('about-info'),
  aboutOpen: (what) => (['github', 'licences', 'data'].includes(what) ? ipcRenderer.invoke('about-open', what) : Promise.resolve(false)),
  onAnalyzeProgress: (cb) => subscribe('analyze-progress', cb),
  onProgress: (cb) => subscribe('progress', cb),
});
