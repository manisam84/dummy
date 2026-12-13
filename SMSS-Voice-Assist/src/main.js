const { app, BrowserWindow, ipcMain, session: electronSession } = require('electron');
const path = require('path');
const config = require('./config');
const { SessionStore } = require('./sessions');
const { detectLLMServers, testEndpoint, pcm16ToWav, transcribe, streamChat, sentences, synthesize } = require('./pipeline');

let win, store, cfg;
let current = null;      // active session
let chunks = [];         // live PCM chunks of the utterance being spoken
let turnAbort = null;    // cancels the in-flight turn (barge-in / stop)
let turnBusy = false;

const send = (ch, payload) => win && !win.isDestroyed() && win.webContents.send(ch, payload);

function createWindow() {
  win = new BrowserWindow({
    width: 1000, height: 700, minWidth: 760, minHeight: 520,
    backgroundColor: '#faf9f5', title: 'SMSS-Voice-Assist',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function historyMessages(current) {
  const msgs = [{ role: 'system', content: cfg.llm.system }];
  for (const t of current.turns) {
    msgs.push({ role: 'user', content: t.user.text });
    msgs.push({ role: 'assistant', content: t.assistant.text });
  }
  return msgs;
}

const TEXT_EXT = /\.(txt|md|csv|json|log|js|ts|py|html|css|yml|yaml|xml|sh)$/i;
const safeName = (n) => path.basename(String(n)).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'file';

function ensureSession() {
  if (!current) { current = store.create(); send('session', { id: current.id }); }
  return current;
}

// Uploaded files: images go to the model as image_url parts, text files are inlined.
function buildUserContent(text, atts) {
  let body = text;
  const images = [];
  for (const a of atts) {
    if (a.mime.startsWith('image/')) images.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.data.toString('base64')}` } });
    else if (a.mime.startsWith('text/') || TEXT_EXT.test(a.name)) body += `\n\n[Attached file: ${a.name}]\n${a.data.toString('utf8').slice(0, 20000)}`;
    else body += `\n\n[Attached file: ${a.name} (type not readable by the model)]`;
  }
  return images.length ? [{ type: 'text', text: body }, ...images] : body;
}

async function runTurn(pcm, opts) {
  const ac = (turnAbort = new AbortController());
  turnBusy = true;
  const sess = ensureSession();
  const id = sess.turns.length + 1;
  const atts = (opts.attachments || []).map((a) => ({ name: safeName(a.name), mime: a.mime || '', data: Buffer.from(a.data) }));
  const turn = { id, at: Date.now(), user: { audio: null, text: '', ms: Math.round((pcm.length / 2 / 16000) * 1000), attachments: [] },
    assistant: { audio: [], text: '' }, thinking: opts.thinking || cfg.llm.thinking };
  try {
    send('state', 'thinking');
    const userText = await transcribe(cfg.stt, pcm16ToWav(pcm), ac.signal);
    turn.user.audio = store.addFile(sess, `turn${id}-user.wav`, pcm16ToWav(pcm));
    if (!userText) { send('state', 'idle'); return; }   // noise, nothing said
    turn.user.text = userText;
    atts.forEach((a, i) => turn.user.attachments.push({ name: a.name, mime: a.mime, file: store.addFile(sess, `turn${id}-att${i + 1}-${a.name}`, a.data) }));
    send('transcript', { role: 'user', text: userText, attachments: turn.user.attachments });

    const messages = [...historyMessages(sess), { role: 'user', content: buildUserContent(userText, atts) }];
    let n = 0;
    const llm = { ...cfg.llm, thinking: turn.thinking };
    for await (const sentence of sentences(streamChat(llm, messages, ac.signal))) {
      turn.assistant.text += (turn.assistant.text ? ' ' : '') + sentence;
      send('transcript', { role: 'assistant', text: turn.assistant.text });
      const audio = await synthesize(cfg.tts, sentence, ac.signal);
      const name = store.addFile(sess, `turn${id}-reply${++n}.${audio.ext}`, audio.data);
      turn.assistant.audio.push({ file: name, text: sentence });
      send('audio', { data: audio.data, mime: audio.mime });   // play while the LLM is still generating
    }
    send('reply-done');
  } catch (e) {
    if (ac.signal.aborted) turn.interrupted = true;
    else send('error', e.message);
  } finally {
    // Persist whatever was captured, even for interrupted turns.
    if (turn.user.text) store.addTurn(sess, turn);
    turnBusy = false;
    turnAbort = null;
    send('sessions-changed');
  }
}

ipcMain.handle('session:new', () => {
  turnAbort?.abort();
  if (current) { store.end(current); current = null; }
  chunks = [];
  send('sessions-changed');
});
ipcMain.on('mic:chunk', (_e, buf) => { chunks.push(Buffer.from(buf)); });          // live stream of speech
ipcMain.on('mic:discard', () => { chunks = []; });
ipcMain.on('turn:end', (_e, opts) => {
  const pcm = Buffer.concat(chunks);
  chunks = [];
  if (turnBusy || pcm.length < 16000 * 2 * 0.3) return send('state', 'idle');      // <300ms: ignore
  runTurn(pcm, opts || {});
});
ipcMain.on('barge-in', () => turnAbort?.abort());

ipcMain.handle('sessions:list', () => store.list());
ipcMain.handle('sessions:get', (_e, id) => store.get(path.basename(id)));
ipcMain.handle('sessions:audio', (_e, id, file) => store.readAudio(id, file));
ipcMain.handle('sessions:delete', (_e, id) => { if (current?.id === id) { turnAbort?.abort(); current = null; } store.remove(id); });
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('endpoint:test', (_e, kind, c) => testEndpoint(kind, c));
ipcMain.handle('endpoint:detect', () => detectLLMServers());
ipcMain.handle('config:presets', () => config.PRESETS);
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
