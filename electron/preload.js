const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  openFileDialog: () => ipcRenderer.invoke('dialog:openFiles'),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  getFileStats: (filePath) => ipcRenderer.invoke('file:getStats', filePath),
  cacheRead: (key) => ipcRenderer.invoke('cache:read', key),
  cacheWrite: (key, value) => ipcRenderer.invoke('cache:write', key, value),
  cacheReadAll: () => ipcRenderer.invoke('cache:readAll'),
  waveformRead: (key) => ipcRenderer.invoke('waveform:read', key),
  waveformWrite: (key, bytes) => ipcRenderer.invoke('waveform:write', key, bytes),
  getAudioMetadata: (filePath) => ipcRenderer.invoke('audio:getMetadata', filePath),
  librarySave: (tracks) => ipcRenderer.invoke('library:save', tracks),
  libraryLoad: () => ipcRenderer.invoke('library:load'),
  libraryClear: () => ipcRenderer.invoke('library:clear'),
  playlistsLoad: () => ipcRenderer.invoke('playlists:load'),
  playlistsSave: (playlists) => ipcRenderer.invoke('playlists:save', playlists),
  reportSave: (report) => ipcRenderer.invoke('report:save', report),
  stemsReady: () => ipcRenderer.invoke('stems:ready'),
  stemsHave: (keys) => ipcRenderer.invoke('stems:have', keys),
  stemsRead: (key) => ipcRenderer.invoke('stems:read', key),
  stemsSplit: (key, filePath) => ipcRenderer.invoke('stems:split', key, filePath),
});

/** The queue on a phone, see phoneRemote.cjs. */
const listen = (channel) => (handler) => {
  const listener = (_, message) => handler(message);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};
contextBridge.exposeInMainWorld('phoneAPI', {
  start: () => ipcRenderer.invoke('phone:start'),
  stop: () => ipcRenderer.invoke('phone:stop'),
  status: () => ipcRenderer.invoke('phone:status'),
  publish: (news) => ipcRenderer.invoke('phone:publish', news),
  onStatus: listen('phone:status'),
  onCommand: listen('phone:command'),
});
