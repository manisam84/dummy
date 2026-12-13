const { contextBridge, ipcRenderer } = require('electron');
const on = (ch) => (fn) => { const h = (_e, p) => fn(p); ipcRenderer.on(ch, h); return () => ipcRenderer.off(ch, h); };

contextBridge.exposeInMainWorld('api', {
  startSession: () => ipcRenderer.invoke('session:start'),
  stopSession: () => ipcRenderer.invoke('session:stop'),
  micChunk: (buf) => ipcRenderer.send('mic:chunk', buf),
  micEnd: () => ipcRenderer.send('mic:end'),
  micDiscard: () => ipcRenderer.send('mic:discard'),
  bargeIn: () => ipcRenderer.send('barge-in'),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  getSession: (id) => ipcRenderer.invoke('sessions:get', id),
  getAudio: (id, file) => ipcRenderer.invoke('sessions:audio', id, file),
  deleteSession: (id) => ipcRenderer.invoke('sessions:delete', id),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (c) => ipcRenderer.invoke('config:set', c),
  onState: on('state'), onTranscript: on('transcript'), onAudio: on('audio'),
  onReplyDone: on('reply-done'), onError: on('error'), onSessionsChanged: on('sessions-changed'),
});
