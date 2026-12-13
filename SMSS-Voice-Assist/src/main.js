const { app, BrowserWindow, ipcMain, shell, session: electronSession } = require('electron');
const log = require('./log');
const path = require('path');
const config = require('./config');
const { SessionStore } = require('./sessions');
const pipeline = require('./pipeline');
const { detectLLMServers, testEndpoint, pcm16ToWav, transcribe, streamChat, sentences, synthesize } = pipeline;

let win, store, cfg;

// ---- request trace: last 10 HTTP requests (shown in the Debugging dashboard) ----
let lastLLM = 0, warming = false;
async function warm(reason) {
  if (warming || turnBusy || Date.now() - lastLLM < 3 * 60 * 1000) return;   // models stay loaded a few minutes
  warming = true;
  try { log.info(`warming up LLM (${reason})`); await pipeline.warmLLM(cfg.llm); lastLLM = Date.now(); }
  catch (e) { log.warn('LLM warm-up failed', e); }
  finally { warming = false; }
}
const traces = [];
let traceSeq = 0, traceTimer = null;
const pushTraces = () => { traceTimer ||= setTimeout(() => { traceTimer = null; send('trace', traces); }, 100); };
pipeline.setTracer({
  start(info) {
    const rec = { id: ++traceSeq, at: Date.now(), marks: [], status: null, statusText: '', resHeaders: {}, resBody: '', ms: null, error: null, done: false, ...info };
    traces.unshift(rec); traces.length = Math.min(traces.length, 10);
    log.info(`#${rec.id} -> ${rec.method} ${rec.url} [${rec.stage}]`);
    log.debug(`#${rec.id} request headers: ${JSON.stringify(rec.reqHeaders)}\n#${rec.id} request body:\n${rec.reqBody}`);
    pushTraces();
    return {
      mark(label) { rec.marks.push({ label, ms: Date.now() - rec.at }); log.info(`#${rec.id} ${label} after ${Date.now() - rec.at} ms`); pushTraces(); },
      response(status, statusText, headers) { rec.marks.push({ label: 'response headers', ms: Date.now() - rec.at }); rec.status = status; rec.statusText = statusText; rec.resHeaders = headers; log.debug(`#${rec.id} <- ${status} ${statusText} headers: ${JSON.stringify(headers)}`); pushTraces(); },
      chunk(t) { if (rec.resBody.length < 20000) rec.resBody += t; pushTraces(); },
      body(t) { rec.resBody = t.length > 20000 ? t.slice(0, 20000) + '\n…[truncated]' : t; },
      note(t) { rec.resBody += (rec.resBody ? '\n\n' : '') + t; },
      end(err) {
        if (rec.done) return;
        rec.done = true; rec.ms = Date.now() - rec.at;
        if (err) rec.error = err.name === 'AbortError' ? 'aborted (interrupted)' : String(err.cause?.code || err.message || err);
        (rec.error ? log.warn : log.info)(`#${rec.id} <- ${rec.status ?? 'no response'} in ${rec.ms} ms${rec.error ? ' ERROR ' + rec.error : ''}`);
        log.debug(`#${rec.id} response body:\n${rec.resBody}`);
        pushTraces();
      },
    };
  },
});
let current = null;      // active session
let chunks = [];         // live PCM chunks of the utterance being spoken
let turnAbort = null;    // cancels the in-flight turn (barge-in / stop)
let turnBusy = false;
let pendingVoice = null; // PCM of a dictated message waiting in the text box; saved with the turn it becomes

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
  const typed = typeof opts.text === 'string';          // text box / dictation: no speech-to-text needed
  const turn = { id, at: Date.now(), source: opts.source || (typed ? 'text' : 'voice'),
    user: { audio: null, text: '', ms: Math.round((pcm.length / 2 / 16000) * 1000), attachments: [] },
    assistant: { audio: [], text: '' }, thinking: opts.thinking || cfg.llm.thinking };
  try {
    send('state', 'thinking');
    const t0 = Date.now();
    let userText;
    if (typed) userText = opts.text.trim();
    else {
      log.info(`turn ${id}: STT -> ${cfg.stt.url} (${turn.user.ms} ms of audio)`);
      userText = await transcribe(cfg.stt, pcm16ToWav(pcm), ac.signal);
      log.info(`turn ${id}: STT ok in ${Date.now() - t0} ms, ${userText.length} chars`);
    }
    if (pcm.length) turn.user.audio = store.addFile(sess, `turn${id}-user.wav`, pcm16ToWav(pcm));
    if (!userText) { send('state', 'idle'); return; }   // noise, nothing said
    turn.user.text = userText;
    atts.forEach((a, i) => turn.user.attachments.push({ name: a.name, mime: a.mime, file: store.addFile(sess, `turn${id}-att${i + 1}-${a.name}`, a.data) }));
    send('transcript', { role: 'user', text: userText, attachments: turn.user.attachments });

    const messages = [...historyMessages(sess), { role: 'user', content: buildUserContent(userText, atts) }];
    let n = 0;
    const llm = { ...cfg.llm, thinking: turn.thinking };
    lastLLM = Date.now();
    log.info(`turn ${id}: thinking=${llm.thinking} -> sending ${JSON.stringify(pipeline.thinkingParams(llm)) || '{}'} (${llm.thinkingParam})`);
    log.info(`turn ${id}: LLM -> ${llm.url} model=${llm.model} thinking=${llm.thinking} attachments=${atts.length} mode=${typed ? 'text (no TTS)' : 'voice'}`);
    if (typed) {
      // Text in -> text out: stream tokens straight to the screen; speech-to-text and text-to-speech are not called.
      let last = 0;
      for await (const tok of streamChat(llm, messages, ac.signal)) {
        if (!turn.assistant.text) log.info(`turn ${id}: first answer token after ${Date.now() - t0} ms`);
        turn.assistant.text += tok;
        if (Date.now() - last > 60) { last = Date.now(); send('transcript', { role: 'assistant', text: turn.assistant.text }); }
      }
      turn.assistant.text = turn.assistant.text.trim();
      send('transcript', { role: 'assistant', text: turn.assistant.text });
    } else {
      for await (const sentence of sentences(streamChat(llm, messages, ac.signal))) {
        turn.assistant.text += (turn.assistant.text ? ' ' : '') + sentence;
        send('transcript', { role: 'assistant', text: turn.assistant.text });
        const t1 = Date.now();
        const audio = await synthesize(cfg.tts, sentence, ac.signal);
        log.info(`turn ${id}: TTS chunk ${n + 1} ok in ${Date.now() - t1} ms (${audio.data.length} bytes, ${audio.mime})`);
        const name = store.addFile(sess, `turn${id}-reply${++n}.${audio.ext}`, audio.data);
        turn.assistant.audio.push({ file: name, text: sentence });
        send('audio', { data: audio.data, mime: audio.mime });   // play while the LLM is still generating
      }
    }
    lastLLM = Date.now();
    log.info(`turn ${id}: done in ${Date.now() - t0} ms, ${turn.assistant.audio.length} audio chunk(s)`);
    send('reply-done');
  } catch (e) {
    if (ac.signal.aborted) { turn.interrupted = true; log.info(`turn ${id}: interrupted`); }
    else { log.error(`turn ${id} failed`, e); send('error', e.message); }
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
ipcMain.on('mic:discard', () => { chunks = []; warm('microphone opened'); });
// Mic "uncheck": transcribe the recording and hand the text back for the text box (nothing is sent to the LLM yet).
ipcMain.handle('voice:transcribe', async () => {
  const pcm = Buffer.concat(chunks);
  chunks = [];
  if (pcm.length < 16000 * 2 * 0.3) return { text: '' };
  try {
    const t0 = Date.now();
    const text = await transcribe(cfg.stt, pcm16ToWav(pcm));
    log.info(`dictation: STT ok in ${Date.now() - t0} ms, ${text.length} chars`);
    pendingVoice = pcm;
    return { text };
  } catch (e) { log.error('dictation failed', e); return { error: e.message }; }
});
// Text box send (also used for edited dictation).
ipcMain.on('turn:text', async (_e, opts) => {
  log.debug(`turn:text received (${String(opts.text).length} chars, ${(opts.attachments || []).length} attachments, busy=${turnBusy})`);
  if (turnBusy) {                                      // typing while the assistant talks: interrupt it first
    turnAbort?.abort();
    for (let i = 0; i < 40 && turnBusy; i++) await new Promise((r) => setTimeout(r, 50));
    if (turnBusy) return;
  }
  const pcm = pendingVoice || Buffer.alloc(0);
  pendingVoice = null;
  runTurn(pcm, { ...opts, source: pcm.length ? 'dictation' : 'text' });
});
ipcMain.on('turn:end', (_e, opts) => {
  const pcm = Buffer.concat(chunks);
  chunks = [];
  pendingVoice = null;
  if (turnBusy || pcm.length < 16000 * 2 * 0.3) return send('state', 'idle');      // <300ms: ignore
  runTurn(pcm, opts || {});
});
ipcMain.on('barge-in', () => turnAbort?.abort());

ipcMain.handle('sessions:list', () => store.list());
ipcMain.handle('sessions:get', (_e, id) => store.get(path.basename(id)));
ipcMain.handle('sessions:audio', (_e, id, file) => store.readAudio(id, file));
ipcMain.handle('sessions:delete', (_e, id) => { if (current?.id === id) { turnAbort?.abort(); current = null; } store.remove(id); });
ipcMain.on('llm:warm', () => warm('user is about to send'));
ipcMain.handle('trace:list', () => traces);
ipcMain.handle('trace:clear', () => { traces.length = 0; send('trace', traces); });
ipcMain.handle('log:open', () => { shell.showItemInFolder(log.path()); return log.path(); });
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('endpoint:test', async (_e, kind, c) => {
  const r = await testEndpoint(kind, c);
  r.ok ? log.info(`test ${kind} ok: ${c.url} (${r.ms} ms)`) : log.warn(`test ${kind} failed: ${c.url} - ${r.error}`);
  return r;
});
ipcMain.handle('endpoint:detect', () => detectLLMServers());
ipcMain.handle('config:presets', () => config.PRESETS);
ipcMain.handle('config:get', () => cfg);
ipcMain.handle('config:set', (_e, next) => {
  cfg = config.save(app.getPath('userData'), next);
  log.setLevel(cfg.debug.level);
  lastLLM = 0; warm('settings saved');
  log.info(`settings saved: stt=${cfg.stt.url} llm=${cfg.llm.url} (${cfg.llm.model}) tts=${cfg.tts.url}`);
  return cfg;
});

app.whenReady().then(() => {
  log.init(path.join(app.getPath('userData'), 'logs'));
  log.setLevel(config.load(app.getPath('userData')).debug.level);
  log.info(`SMSS-Voice-Assist ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform} ${process.arch})`);
  store = new SessionStore(path.join(app.getPath('userData'), 'sessions'));
  cfg = config.load(app.getPath('userData'));
  // Only the microphone may be requested by the page.
  electronSession.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'));
  createWindow();
  warm('app start');
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) log.warn('renderer: ' + msg); });   // warnings + errors from the UI
});
process.on('uncaughtException', (e) => log.error('uncaughtException', e));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', e));
app.on('window-all-closed', () => app.quit());
