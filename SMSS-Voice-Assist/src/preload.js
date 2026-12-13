const { contextBridge, ipcRenderer } = require('electron');
const on = (ch) => (fn) => { const h = (_e, p) => fn(p); ipcRenderer.on(ch, h); return () => ipcRenderer.off(ch, h); };

contextBridge.exposeInMainWorld('api', {
  newSession: () => ipcRenderer.invoke('session:new'),
  micChunk: (buf) => ipcRenderer.send('mic:chunk', buf),
  transcribeVoice: () => ipcRenderer.invoke('voice:transcribe'),
  submitText: (opts) => ipcRenderer.send('turn:text', opts),
  submitTurn: (opts) => ipcRenderer.send('turn:end', opts),
  micDiscard: () => ipcRenderer.send('mic:discard'),
  bargeIn: () => ipcRenderer.send('barge-in'),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  getSession: (id) => ipcRenderer.invoke('sessions:get', id),
  getAudio: (id, file) => ipcRenderer.invoke('sessions:audio', id, file),
  deleteSession: (id) => ipcRenderer.invoke('sessions:delete', id),
  warmLLM: () => ipcRenderer.send('llm:warm'),
  listTraces: () => ipcRenderer.invoke('trace:list'),
  clearTraces: () => ipcRenderer.invoke('trace:clear'),
  onTrace: on('trace'),
  openLog: () => ipcRenderer.invoke('log:open'),
  getVersion: () => ipcRenderer.invoke('app:version'),
  testEndpoint: (kind, c) => ipcRenderer.invoke('endpoint:test', kind, c),
  detectLLM: () => ipcRenderer.invoke('endpoint:detect'),
  getPresets: () => ipcRenderer.invoke('config:presets'),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (c) => ipcRenderer.invoke('config:set', c),
  onState: on('state'), onSession: on('session'), onTranscript: on('transcript'), onAudio: on('audio'),
  onReplyDone: on('reply-done'), onError: on('error'), onSessionsChanged: on('sessions-changed'),
});
