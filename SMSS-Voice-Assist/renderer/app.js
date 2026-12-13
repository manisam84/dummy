const $ = (id) => document.getElementById(id);
const FRAME_MS = 32, PREROLL = 8;           // 512-sample frames @16 kHz; ~256 ms kept before speech onset

let cfg, mode = 'off';                      // mode: off | live (hands-free VAD) | record (one voice message)
let busy = 'idle';                          // idle | thinking | speaking
let micCtx, stream, node, playCtx, analyser;
let currentId = null, viewId = null;        // session being recorded into / session on screen
let staged = [];                            // files attached via +
let note = '';                              // transient status, e.g. while dictation is being transcribed
let inLevel = 0, outLevel = 0, recStart = 0;
let replyDone = true, playing = null;
const queue = [];
const vad = { speaking: false, voiced: 0, silent: 0, pre: [] };

// ---------- status / buttons ----------
function render() {
  const status = note ? note : mode === 'record' ? `Recording… ${Math.floor((Date.now() - recStart) / 1000)}s — press the mic to put it in the text box, or send`
    : busy === 'thinking' ? 'Thinking…'
    : busy === 'speaking' ? 'Speaking — talk to interrupt'
    : mode === 'live' ? 'Listening…' : '';
  $('status').textContent = status;
  $('liveline').hidden = !status;
  $('micBtn').classList.toggle('on', mode === 'record');
  $('liveBtn').classList.toggle('on', mode === 'live');
  $('micBtn').disabled = mode === 'live';
  $('liveBtn').disabled = mode === 'record';
  $('sendBtn').disabled = !!note || !(mode === 'record' || $('textBox').value.trim() || (staged.some(isAudio) && busy !== 'thinking'));
  document.body.classList.toggle('has-msgs', $('messages').children.length > 0);
}
const setBusy = (b) => { busy = b; render(); };
const showError = (m) => { $('errText').textContent = m; $('error').hidden = !m; };
$('errLog').onclick = () => window.api.openLog();
$('logBtn').onclick = () => window.api.openLog();
setInterval(() => mode === 'record' && render(), 500);

// ---------- microphone ----------
const toInt16 = (f32) => { const o = new Int16Array(f32.length); for (let i = 0; i < f32.length; i++) o[i] = Math.max(-1, Math.min(1, f32[i])) * 0x7fff; return o.buffer; };

function onFrame(f32) {
  let sum = 0; for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
  const rms = Math.sqrt(sum / f32.length);
  inLevel = Math.max(inLevel * 0.8, rms * 8);
  if (mode === 'record') return void window.api.micChunk(toInt16(f32));
  if (mode !== 'live' || busy === 'thinking') return;

  const voiced = rms > cfg.vad.threshold * (busy === 'speaking' ? 2.5 : 1);   // harder to trigger while we speak
  if (!vad.speaking) {
    vad.pre.push(f32); if (vad.pre.length > PREROLL) vad.pre.shift();
    vad.voiced = voiced ? vad.voiced + 1 : 0;
    if (vad.voiced >= (busy === 'speaking' ? 8 : 3)) {       // ~100 ms to start, ~250 ms to barge in
      if (busy === 'speaking') bargeIn();
      vad.speaking = true; vad.silent = 0;
      vad.pre.forEach((f) => window.api.micChunk(toInt16(f))); vad.pre = [];
    }
    return;
  }
  window.api.micChunk(toInt16(f32));                          // live stream to the app core
  vad.silent = voiced ? 0 : vad.silent + 1;
  if (vad.silent * FRAME_MS >= cfg.vad.silenceMs) { vad.speaking = false; vad.voiced = 0; submit(); }
}

async function startMic() {
  if (micCtx) return;
  stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
  micCtx = new AudioContext({ sampleRate: 16000 });
  await micCtx.audioWorklet.addModule('mic-worklet.js');
  node = new AudioWorkletNode(micCtx, 'framer');
  node.port.onmessage = (e) => onFrame(e.data);
  micCtx.createMediaStreamSource(stream).connect(node);
}
function stopMic() { stream?.getTracks().forEach((t) => t.stop()); micCtx?.close(); stream = micCtx = node = null; }

// Sends the captured utterance (+ non-audio attachments + thinking level) for processing.
async function submit() {
  const files = staged.filter((f) => !isAudio(f));
  staged = staged.filter(isAudio); renderChips();
  const attachments = await Promise.all(files.map(async (f) => ({ name: f.name, mime: f.type, data: new Uint8Array(await f.arrayBuffer()) })));
  focusLive();
  setBusy('thinking');
  window.api.submitTurn({ thinking: $('thinking').value, attachments });
}

// ---------- buttons ----------
$('micBtn').onclick = async () => {
  showError('');
  if (mode === 'record') return finishDictation();
  if (busy !== 'idle') bargeIn();
  try { await startMic(); } catch (e) { return showError('Microphone unavailable: ' + e.message); }
  window.api.micDiscard(); mode = 'record'; recStart = Date.now(); render();
};
// Mic unchecked: transcribe and show the voice content in the text box for editing.
async function finishDictation() {
  mode = 'off'; stopMic(); note = 'Transcribing…'; render();
  const r = await window.api.transcribeVoice();
  note = ''; render();
  if (r.error) return showError(r.error);
  if (!r.text) return showError('No speech detected. Try again.');
  const box = $('textBox');
  box.value = box.value.trim() ? box.value.trim() + ' ' + r.text : r.text;
  autoGrow(); box.focus(); render();
}
function finishRecording() { mode = 'off'; if (!micCtx) return; stopMic(); submit(); }

$('liveBtn').onclick = async () => {
  showError('');
  if (mode === 'live') { mode = 'off'; vad.speaking = false; vad.pre = []; stopPlayback(); stopMic(); setBusy('idle'); return; }
  try { await startMic(); } catch (e) { return showError('Microphone unavailable: ' + e.message); }
  window.api.micDiscard(); vad.speaking = false; vad.pre = []; mode = 'live'; render();
};

$('sendBtn').onclick = async () => {
  if (mode === 'record') return finishRecording();       // send the recording straight away
  if ($('textBox').value.trim()) return sendText();
  const f = staged.find(isAudio);                               // an uploaded audio file is the spoken request
  if (!f) return;
  try { await sendAudioFile(f); } catch (e) { showError('Could not read that audio file: ' + e.message); }
};
async function sendText() {
  const text = $('textBox').value.trim(); if (!text) return;
  showError('');
  const files = staged.filter((f) => !isAudio(f));
  const attachments = await Promise.all(files.map(async (f) => ({ name: f.name, mime: f.type, data: new Uint8Array(await f.arrayBuffer()) })));
  staged = staged.filter(isAudio); renderChips();
  $('textBox').value = ''; autoGrow();
  if (busy !== 'idle') { stopPlayback(); replyDone = true; }
  focusLive(); setBusy('thinking');
  window.api.submitText({ text, thinking: $('thinking').value, attachments });
}
function autoGrow() { const b = $('textBox'); b.style.height = 'auto'; b.style.height = Math.min(b.scrollHeight, 160) + 'px'; }
$('textBox').addEventListener('input', () => { autoGrow(); render(); window.api.warmLLM(); });   // warm the model while the user types
$('textBox').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendText(); } });
async function sendAudioFile(file) {
  const ctx = new AudioContext({ sampleRate: 16000 });          // decoding resamples to 16 kHz
  const buf = await ctx.decodeAudioData(await file.arrayBuffer()); ctx.close();
  const mono = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) buf.getChannelData(c).forEach((v, i) => (mono[i] += v / buf.numberOfChannels));
  window.api.micDiscard();
  for (let i = 0; i < mono.length; i += 16000) window.api.micChunk(toInt16(mono.subarray(i, i + 16000)));
  staged = staged.filter((x) => x !== file);
  submit();
}

// ---------- plus menu / attachments ----------
const isAudio = (f) => f.type.startsWith('audio/');
$('plusBtn').onclick = (e) => { e.stopPropagation(); $('plusMenu').hidden = !$('plusMenu').hidden; };
document.addEventListener('click', () => { $('plusMenu').hidden = true; $('sheet').hidden = true; $('settingsMenu').hidden = true; });
$('addFiles').onclick = () => $('fileInput').click();
$('menuSettings').onclick = () => openPanel('dlgModel');
$('fileInput').onchange = (e) => { staged.push(...e.target.files); e.target.value = ''; renderChips(); };
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key.toLowerCase() === 'u') { e.preventDefault(); $('fileInput').click(); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); staged.push(...e.dataTransfer.files); renderChips(); });
function renderChips() {
  const box = $('chips'); box.textContent = '';
  staged.forEach((f, i) => {
    const c = document.createElement('span'); c.className = 'chip';
    c.append(f.name + (isAudio(f) ? ' (audio request)' : ''));
    const x = document.createElement('button'); x.title = 'Remove'; x.innerHTML = '<svg class="i"><use href="#i-x"/></svg>';
    x.onclick = () => { staged.splice(i, 1); renderChips(); };
    c.append(x); box.append(c);
  });
  render();
}

// ---------- playback ----------
function ensurePlayCtx() {
  if (playCtx) return;
  playCtx = new AudioContext();
  analyser = playCtx.createAnalyser(); analyser.fftSize = 512; analyser.connect(playCtx.destination);
}
async function enqueue(data) {
  ensurePlayCtx();
  queue.push(await playCtx.decodeAudioData(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  if (!playing) playNext();
}
function playNext() {
  const buf = queue.shift();
  if (!buf) { playing = null; if (replyDone) setBusy('idle'); return; }
  const src = playCtx.createBufferSource();
  src.buffer = buf; src.connect(analyser);
  src.onended = () => { if (playing === src) playNext(); };
  playing = src; src.start(); setBusy('speaking');
}
function stopPlayback() { queue.length = 0; const p = playing; playing = null; if (p) { p.onended = null; try { p.stop(); } catch {} } }
function bargeIn() { stopPlayback(); window.api.bargeIn(); replyDone = true; setBusy('idle'); }

// ---------- level bars ----------
const bars = [...document.querySelectorAll('.bars i')], tbuf = new Uint8Array(256);
(function loop(t) {
  let lvl = 0;
  if (busy === 'speaking' && analyser) {
    analyser.getByteTimeDomainData(tbuf);
    let s = 0; for (const v of tbuf) { const d = (v - 128) / 128; s += d * d; }
    lvl = Math.min(1, Math.sqrt(s / tbuf.length) * 3);
  } else if (mode !== 'off') lvl = Math.min(1, inLevel);
  else if (busy === 'thinking') lvl = 0.25 + 0.2 * Math.sin(t / 150);
  outLevel += (lvl - outLevel) * 0.3;
  bars.forEach((b, i) => { b.style.height = 4 + outLevel * 18 * (0.55 + 0.45 * Math.sin(t / 120 + i * 1.3)) + 'px'; });
  requestAnimationFrame(loop);
})(0);

// ---------- events from the app core ----------
let pending = null;                                         // live message elements for the turn in flight
window.api.onSession(({ id }) => { currentId = id; if (!viewId) viewId = id; });
window.api.onState((s) => { if (s === 'thinking') setBusy('thinking'); else if (s === 'idle' && busy !== 'speaking') setBusy('idle'); });
window.api.onTranscript(({ role, text, attachments }) => {
  if (viewId !== currentId) return;
  if (role === 'user') {
    const u = message('user', text, attachments); const a = message('asst', '…'); a.querySelector('.txt').classList.add('pending');
    pending = { asst: a };
    $('messages').append(u, a);
  } else if (pending) { const t = pending.asst.querySelector('.txt'); t.classList.remove('pending'); t.textContent = text; }
  scrollDown(); render();
});
window.api.onAudio(({ data }) => { replyDone = false; enqueue(data); });
window.api.onReplyDone(() => { replyDone = true; if (!playing && !queue.length) setBusy('idle'); });
window.api.onError((m) => { showError(m); setBusy('idle'); });
window.api.onSessionsChanged(async () => { refreshList(); if (currentId && viewId === currentId) renderSession(currentId); });

// ---------- thread ----------
const scrollDown = () => { const t = $('thread'); t.scrollTop = t.scrollHeight; };
function message(kind, text, atts = []) {
  const m = document.createElement('div'); m.className = 'msg ' + kind;
  const t = document.createElement('div'); t.className = 'txt'; t.textContent = text; m.append(t);
  atts.forEach((a) => { const c = document.createElement('div'); c.className = 'att'; c.textContent = '📎 ' + a.name; m.append(c); });
  return m;
}
const urls = [];
async function player(id, file) {
  const bytes = await window.api.getAudio(id, file);
  const url = URL.createObjectURL(new Blob([bytes], { type: file.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg' })); urls.push(url);
  const a = document.createElement('audio'); a.controls = true; a.src = url; return a;
}
// One player for a whole reply: its sentence chunks play back to back.
async function replyPlayer(id, chunks) {
  const srcs = [];
  for (const c of chunks) srcs.push((await player(id, c.file)).src);
  const a = document.createElement('audio'); a.controls = true; a.src = srcs[0]; let i = 0;
  a.onended = () => { if (++i < srcs.length) { a.src = srcs[i]; a.play(); } else { i = 0; a.src = srcs[0]; } };
  return a;
}
async function renderSession(id) {
  let s; try { s = await window.api.getSession(id); } catch { return; }
  if (viewId !== id) return;
  urls.splice(0).forEach(URL.revokeObjectURL);
  const box = document.createDocumentFragment();
  for (const t of s.turns) {
    const u = message('user', t.user.text, t.user.attachments); if (t.user.audio) u.append(await player(id, t.user.audio));
    const a = message('asst', t.assistant.text); if (t.assistant.audio.length) a.append(await replyPlayer(id, t.assistant.audio));
    if (t.interrupted) { const n = document.createElement('div'); n.className = 'note'; n.textContent = 'Interrupted'; a.append(n); }
    box.append(u, a);
  }
  if (viewId !== id) return;
  $('messages').replaceChildren(box); pending = null;
  $('title').textContent = s.title; $('menuBtn').hidden = false;
  scrollDown(); render();
}
function showSession(id) {
  leaveDebug(); viewId = id; $('messages').replaceChildren(); document.body.classList.remove('has-msgs'); if (id) renderSession(id); else { $('title').textContent = 'New session'; $('menuBtn').hidden = true; render(); } refreshList(); }
function focusLive() { leaveDebug(); if (viewId !== currentId || !currentId) { showSession(currentId); } }

$('newBtn').onclick = async () => {
  leaveDebug();
  if (mode !== 'off') { mode = 'off'; stopMic(); }
  stopPlayback(); await window.api.newSession(); currentId = null; staged = []; renderChips(); setBusy('idle'); showSession(null);
};

// ---------- sidebar ----------
let sessions = [];
function group(t) {
  const d = new Date(t), now = new Date(), day = 864e5, diff = new Date(now.toDateString()) - new Date(d.toDateString());
  return diff <= 0 ? 'Today' : diff <= day ? 'Yesterday' : diff <= 7 * day ? 'Previous 7 days' : 'Older';
}
async function refreshList() {
  sessions = await window.api.listSessions();
  const q = $('searchBox').value.trim().toLowerCase(), box = $('sessionList'); box.textContent = '';
  let last = '';
  for (const s of sessions.filter((s) => s.title.toLowerCase().includes(q))) {
    const g = group(s.startedAt);
    if (g !== last) { const h = document.createElement('div'); h.className = 'grp'; h.textContent = g; box.append(h); last = g; }
    const r = document.createElement('div'); r.className = 'row' + (s.id === viewId ? ' on' : ''); r.textContent = s.title; r.title = new Date(s.startedAt).toLocaleString();
    r.onclick = () => showSession(s.id); box.append(r);
  }
}
$('searchBtn').onclick = () => { const b = $('searchBox'); b.hidden = !b.hidden; if (!b.hidden) b.focus(); else { b.value = ''; refreshList(); } };
$('searchBox').oninput = refreshList;
$('menuBtn').onclick = (e) => { e.stopPropagation(); $('sheet').hidden = !$('sheet').hidden; };
$('delBtn').onclick = async () => {
  if (!viewId || !confirm('Delete this session and its audio?')) return;
  const id = viewId; await window.api.deleteSession(id);
  if (id === currentId) currentId = null;
  showSession(null);
};

// ---------- settings ----------
const get = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const fields = () => [...document.querySelectorAll('dialog [name]')];
const field = (name) => document.querySelector(`dialog [name="${name}"]`);
const readForm = () => {
  const next = structuredClone(cfg);
  for (const el of fields()) {
    if (!el.name) continue;
    const keys = el.name.split('.'); let o = next; keys.slice(0, -1).forEach((k) => (o = o[k]));
    o[keys.at(-1)] = el.type === 'number' ? Number(el.value) : el.value.trim();
  }
  return next;
};
let presets = {};
async function runTest(kind) {
  const fs = document.querySelector(`fieldset[data-kind=${kind}]`), out = fs.querySelector('.result'), btn = fs.querySelector('.test'), row = fs.querySelector('.testrow');
  btn.disabled = true; row.className = 'testrow'; out.className = 'result'; out.textContent = 'Testing…';
  const r = await window.api.testEndpoint(kind, readForm()[kind]);
  btn.disabled = false;
  row.className = 'testrow ' + (r.ok ? 'ok' : 'bad');
  out.className = 'result ' + (r.ok ? 'ok' : 'bad');
  out.textContent = r.ok ? `✓ Connected: ${r.detail} (${r.ms} ms)` : `✕ ${r.error}`;
  if (r.ok && r.warn) { const w = document.createElement('span'); w.className = 'warn'; w.textContent = r.warn; out.append(w); }
  if (kind === 'llm' && r.models?.length) $('llmModels').replaceChildren(...r.models.map((m) => new Option(m)));
  return r.ok;
}
$('testAll').onclick = async () => {
  const btn = $('testAll'); btn.disabled = true;
  await Promise.all(['stt', 'llm', 'tts'].map(runTest));
  btn.disabled = false;
};
async function openPanel(id) {
  presets = await window.api.getPresets();
  for (const el of fields()) el.value = get(cfg, el.name) ?? '';
  document.querySelectorAll('fieldset[data-kind]').forEach((fs) => {
    const kind = fs.dataset.kind, sel = fs.querySelector('.preset');
    sel.replaceChildren(new Option('Preset…', ''), ...Object.keys(presets[kind]).map((n) => new Option(n, n)));
    fs.querySelector('.result').textContent = ''; fs.querySelector('.testrow').className = 'testrow';
  });
  $('settingsMenu').hidden = true;
  $(id).showModal();
}
$('settingsBtn').onclick = (e) => { e.stopPropagation(); $('settingsMenu').hidden = !$('settingsMenu').hidden; };
$('miModel').onclick = () => openPanel('dlgModel');
$('miConfig').onclick = () => openPanel('dlgConfig');
$('miDebug').onclick = () => openPanel('dlgDebug');
document.querySelectorAll('fieldset[data-kind]').forEach((fs) => {
  const kind = fs.dataset.kind, out = fs.querySelector('.result');
  fs.querySelector('.preset').onchange = (e) => {                      // fill URL / model / voice from the preset
    const p = presets[kind][e.target.value]; if (!p) return;
    for (const [k, v] of Object.entries(p)) { const el = field(`${kind}.${k}`); if (el) el.value = v; }
    out.className = 'result'; out.textContent = '';
  };
  fs.querySelector('.test').onclick = () => runTest(kind);
});
$('detectBtn').onclick = async (e) => {                              // find a running local LLM server and fill its URL
  const btn = e.currentTarget, out = document.querySelector('fieldset[data-kind=llm] .result');
  btn.disabled = true; out.className = 'result'; out.textContent = 'Scanning local ports…';
  const found = await window.api.detectLLM(); btn.disabled = false;
  if (!found.length) { out.className = 'result bad'; out.textContent = '✕ No LLM server found on localhost. Start Ollama / LM Studio / llama.cpp, or enter the URL manually.'; return; }
  const f = found[0], el = { 'llm.url': field('llm.url'), 'llm.model': field('llm.model') };
  el['llm.url'].value = f.url;
  if (f.models.length) { $('llmModels').replaceChildren(...f.models.map((m) => new Option(m))); if (!f.models.includes(el['llm.model'].value)) el['llm.model'].value = f.models[0]; }
  out.className = 'result ok';
  out.textContent = `✓ Found ${f.name} on port ${f.port}` + (f.models.length ? ` (${f.models.length} model(s))` : '') + (found.length > 1 ? `. Also running: ${found.slice(1).map((x) => `${x.name} :${x.port}`).join(', ')}` : '');
};
document.querySelectorAll('form.sform').forEach((f) => (f.onsubmit = async (e) => {
  if (e.submitter?.value !== 'save') return;
  const next = readForm();
  const bad = f.closest('dialog').id === 'dlgModel' && ['stt', 'llm', 'tts'].find((k) => !/^https?:\/\//.test(next[k].url));
  if (bad) { e.preventDefault(); const r = document.querySelector(`fieldset[data-kind=${bad}] .result`); r.className = 'result bad'; r.textContent = '✕ URL must start with http:// or https://'; return; }
  cfg = await window.api.setConfig(next); $('modelName').textContent = cfg.llm.model; $('thinking').value = cfg.llm.thinking;
  showError('');
}));
$('thinking').onchange = async () => { cfg.llm.thinking = $('thinking').value; cfg = await window.api.setConfig(cfg); };

(async () => {
  cfg = await window.api.getConfig();
  window.api.getVersion().then((v) => { $('ver').textContent = '· v' + v; });
  $('modelName').textContent = cfg.llm.model; $('thinking').value = cfg.llm.thinking;
  const h = new Date().getHours();
  $('greetText').textContent = (h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + ', what’s on your mind?';
  refreshList(); render();
})();

// ---------- Debugging dashboard: last 10 requests ----------
const STAGE = { stt: 'Speech-to-text', llm: 'LLM', 'llm-warmup': 'LLM (warm-up)', 'llm-models': 'LLM (model list)', tts: 'Text-to-speech' };
const expanded = new Set();
const fmtMs = (ms) => (ms == null ? '…' : ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms + ' ms');
const pre = (t) => { const p = document.createElement('pre'); p.textContent = t; return p; };
const pane = (title, ...nodes) => { const d = document.createElement('div'); d.className = 'pane'; const h = document.createElement('h4'); h.textContent = title; d.append(h, ...nodes); return d; };

function renderTraces(list) {
  const body = document.querySelector('#dbTable tbody'); body.textContent = '';
  $('dbEmpty').hidden = list.length > 0;
  const failed = list.filter((t) => t.error || (t.status && t.status >= 400)).length;
  const tiles = [['Requests', list.length, ''], ['Failed', failed, failed ? 'bad' : '']];
  for (const k of ['stt', 'llm', 'tts']) {
    const ms = list.filter((t) => t.stage === k && t.ms != null && !t.error).map((t) => t.ms);
    tiles.push([`${STAGE[k]} avg`, ms.length ? fmtMs(Math.round(ms.reduce((a, b) => a + b, 0) / ms.length)) : '–', '']);
  }
  $('dbTiles').replaceChildren(...tiles.map(([label, val, cls]) => { const d = document.createElement('div'); d.className = 'tile ' + cls; d.innerHTML = '<b></b><span></span>'; d.firstChild.textContent = val; d.lastChild.textContent = label; return d; }));

  for (const t of list) {
    const tr = document.createElement('tr'); tr.className = 'r';
    const cell = (text, cls) => { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; tr.append(td); return td; };
    cell(t.id); cell(new Date(t.at).toLocaleTimeString()); cell(STAGE[t.stage] || t.stage);
    cell(`${t.method} ${t.url}`, 'url');
    const bad = t.error || (t.status && t.status >= 400);
    cell(t.error ? `✕ ${t.error}` : t.status ? `${t.status} ${t.statusText || ''}` : 'sending…', bad ? 'st-bad' : t.done ? 'st-ok' : 'st-run');
    const ft = t.marks?.find((m) => m.label === 'first answer token');
    cell(ft ? fmtMs(ft.ms) : t.stage === 'llm' ? '–' : '');
    cell(fmtMs(t.ms));
    tr.onclick = () => { expanded.has(t.id) ? expanded.delete(t.id) : expanded.add(t.id); renderTraces(list); };
    body.append(tr);
    if (expanded.has(t.id)) {
      const d = document.createElement('tr'); d.className = 'detail'; const td = document.createElement('td'); td.colSpan = 7;
      const g = document.createElement('div'); g.className = 'panes';
      g.append(
        pane('Request sent', pre(`${t.method} ${t.url}`), pre(JSON.stringify(t.reqHeaders, null, 2)), pre(t.reqBody || '(no body)')),
        pane('Response received', pre((t.marks || []).map((m) => `${String(m.ms).padStart(6)} ms  ${m.label}`).join('\n') || '(no timeline)'), pre(t.status ? `${t.status} ${t.statusText || ''}  (${fmtMs(t.ms)})` : t.error || 'waiting…'), pre(JSON.stringify(t.resHeaders || {}, null, 2)), pre(t.resBody || '(no body yet)')),
      );
      td.append(g); d.append(td); body.append(d);
    }
  }
}
async function openDebug() {
  $('plusMenu').hidden = true;
  document.body.classList.add('debugging'); $('debugView').hidden = false; $('title').textContent = 'Debugging'; $('menuBtn').hidden = true;
  renderTraces(await window.api.listTraces());
}
function leaveDebug() { document.body.classList.remove('debugging'); $('debugView').hidden = true; }
let lastTraces = [];
window.api.onTrace((list) => { lastTraces = list; if (document.body.classList.contains('debugging')) renderTraces(list); });
$('openDash').onclick = () => { $('dlgDebug').close(); openDebug(); };
$('dbRefresh').onclick = async () => renderTraces(await window.api.listTraces());
$('dbClear').onclick = async () => { expanded.clear(); await window.api.clearTraces(); renderTraces([]); };
$('dbLog').onclick = () => window.api.openLog();
