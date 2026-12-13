const { app, BrowserWindow, ipcMain, session: electronSession } = require('electron');
const path = require('path');
const config = require('./config');
const { SessionStore } = require('./sessions');
const { pcm16ToWav, transcribe, streamChat, sentences, synthesize } = require('./pipeline');

let win, store, cfg;
let current = null;      // active session
let chunks = [];         // live PCM chunks of the utterance being spoken
let turnAbort = null;    // cancels the in-flight turn (barge-in / stop)
let turnBusy = false;

const send = (ch, payload) => win && !win.isDestroyed() && win.webContents.send(ch, payload);

function createWindow() {
  win = new BrowserWindow({
    width: 1000, height: 700, minWidth: 760, minHeight: 520,
    backgroundColor: '#1a1917', title: 'SMSS-Voice-Assist',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function historyMessages() {
  const msgs = [{ role: 'system', content: cfg.llm.system }];
  for (const t of current.turns) {
    msgs.push({ role: 'user', content: t.user.text });
    msgs.push({ role: 'assistant', content: t.assistant.text });
  }
  return msgs;
}

async function runTurn(pcm) {
  const ac = (turnAbort = new AbortController());
  turnBusy = true;
  const id = current.turns.length + 1;
  const turn = { id, at: Date.now(), user: { audio: null, text: '', ms: Math.round((pcm.length / 2 / 16000) * 1000) },
    assistant: { audio: [], text: '' } };
  try {
    send('state', 'thinking');
    const userText = await transcribe(cfg.stt, pcm16ToWav(pcm), ac.signal);
    turn.user.audio = store.addFile(current, `turn${id}-user.wav`, pcm16ToWav(pcm));
    if (!userText) { send('state', 'listening'); return; }  // noise, nothing said
    turn.user.text = userText;
    send('transcript', { role: 'user', text: userText });

    const messages = [...historyMessages(), { role: 'user', content: userText }];
    let n = 0;
    for await (const sentence of sentences(streamChat(cfg.llm, messages, ac.signal))) {
      turn.assistant.text += (turn.assistant.text ? ' ' : '') + sentence;
      send('transcript', { role: 'assistant', text: turn.assistant.text });
      const audio = await synthesize(cfg.tts, sentence, ac.signal);
      const name = store.addFile(current, `turn${id}-reply${++n}.${audio.ext}`, audio.data);
      turn.assistant.audio.push({ file: name, text: sentence });
      send('audio', { data: audio.data, mime: audio.mime });   // play while the LLM is still generating
      send('state', 'speaking');
    }
    send('reply-done');
  } catch (e) {
    if (ac.signal.aborted) turn.interrupted = true;
    else send('error', e.message);
  } finally {
    // Persist whatever was captured, even for interrupted turns.
    if (turn.user.text) store.addTurn(current, turn);
    turnBusy = false;
    turnAbort = null;
    send('sessions-changed');
  }
}

ipcMain.handle('session:start', () => {
  current = store.create();
  chunks = [];
  return current;
});
ipcMain.handle('session:stop', () => {
  turnAbort?.abort();
  if (current) { store.end(current); current = null; }
  send('sessions-changed');
});
ipcMain.on('mic:chunk', (_e, buf) => { chunks.push(Buffer.from(buf)); });          // live stream of speech
ipcMain.on('mic:discard', () => { chunks = []; });
ipcMain.on('mic:end', () => {
  const pcm = Buffer.concat(chunks);
  chunks = [];
  if (!current || turnBusy || pcm.length < 16000 * 2 * 0.3) return send('state', 'listening'); // <300ms: ignore
  runTurn(pcm);
});
ipcMain.on('barge-in', () => turnAbort?.abort());

ipcMain.handle('sessions:list', () => store.list());
ipcMain.handle('sessions:get', (_e, id) => store.get(path.basename(id)));
ipcMain.handle('sessions:audio', (_e, id, file) => store.readAudio(id, file));
ipcMain.handle('sessions:delete', (_e, id) => store.remove(id));
ipcMain.handle('config:get', () => cfg);
ipcMain.handle('config:set', (_e, next) => (cfg = config.save(app.getPath('userData'), next)));

app.whenReady().then(() => {
  store = new SessionStore(path.join(app.getPath('userData'), 'sessions'));
  cfg = config.load(app.getPath('userData'));
  // Only the microphone may be requested by the page.
  electronSession.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'));
  createWindow();
});
app.on('window-all-closed', () => app.quit());
