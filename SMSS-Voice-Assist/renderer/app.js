const $ = (id) => document.getElementById(id);
const live = $('live'), orb = $('orb');
let cfg, active = false, state = 'idle', micCtx, stream, node, playCtx, analyser;
const FRAME_MS = 32, PREROLL = 8;                 // ~256 ms kept before speech onset
const queue = []; let playing = null; let outLevel = 0, inLevel = 0;

function setState(s) {
  state = s;
  live.dataset.state = s;
  $('status').textContent = { idle: 'Tap to start talking', listening: 'Listening…', thinking: 'Thinking…', speaking: 'Speaking — talk to interrupt' }[s] || s;
}
function showError(msg) { const e = $('error'); e.textContent = msg; e.hidden = !msg; }

// ---------- Microphone: live stream + voice activity detection ----------
const vad = { speaking: false, voiced: 0, silent: 0, pre: [] };
const toInt16 = (f32) => { const o = new Int16Array(f32.length); for (let i = 0; i < f32.length; i++) o[i] = Math.max(-1, Math.min(1, f32[i])) * 0x7fff; return o.buffer; };

function onFrame(f32) {
  let sum = 0; for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
  const rms = Math.sqrt(sum / f32.length);
  inLevel = Math.max(inLevel * 0.8, rms * 8);
  const thr = cfg.vad.threshold * (state === 'speaking' ? 2.5 : 1);   // harder to trigger while we're talking
  const voiced = rms > thr;

  if (!vad.speaking) {
    vad.pre.push(f32); if (vad.pre.length > PREROLL) vad.pre.shift();
    vad.voiced = voiced ? vad.voiced + 1 : 0;
    // Need ~100 ms of voice to start; ~250 ms to barge in on the assistant.
    if (vad.voiced >= (state === 'speaking' ? 8 : 3)) {
      if (state === 'speaking') bargeIn();
      vad.speaking = true; vad.silent = 0;
      vad.pre.forEach((f) => window.api.micChunk(toInt16(f))); vad.pre = [];
    }
    return;
  }
  window.api.micChunk(toInt16(f32));                                   // live stream to the app core
  vad.silent = voiced ? 0 : vad.silent + 1;
  if (vad.silent * FRAME_MS >= cfg.vad.silenceMs) {
    vad.speaking = false; vad.voiced = 0;
    setState('thinking'); $('caption').textContent = '';
    window.api.micEnd();
  }
}

async function startMic() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
  micCtx = new AudioContext({ sampleRate: 16000 });
  await micCtx.audioWorklet.addModule('mic-worklet.js');
  node = new AudioWorkletNode(micCtx, 'framer');
  node.port.onmessage = (e) => { if (active && state !== 'thinking') onFrame(e.data); };
  micCtx.createMediaStreamSource(stream).connect(node);
}
function stopMic() { stream?.getTracks().forEach((t) => t.stop()); micCtx?.close(); stream = micCtx = node = null; }

// ---------- Playback queue ----------
function ensurePlayCtx() {
  if (playCtx) return;
  playCtx = new AudioContext();
  analyser = playCtx.createAnalyser(); analyser.fftSize = 512;
  analyser.connect(playCtx.destination);
}
async function enqueue(data) {
  ensurePlayCtx();
  const buf = await playCtx.decodeAudioData(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  queue.push(buf);
  if (!playing) playNext();
}
function playNext() {
  const buf = queue.shift();
  if (!buf) { playing = null; if (replyDone && active) setState('listening'); return; }
  const src = playCtx.createBufferSource();
  src.buffer = buf; src.connect(analyser);
  src.onended = () => { if (playing === src) playNext(); };
  playing = src; src.start();
  setState('speaking');
}
let replyDone = false;
function stopPlayback() { queue.length = 0; const p = playing; playing = null; if (p) { p.onended = null; try { p.stop(); } catch {} } }
function bargeIn() { stopPlayback(); window.api.bargeIn(); replyDone = true; setState('listening'); }

// ---------- Orb animation ----------
const tbuf = new Uint8Array(256);
(function loop() {
  let lvl = 0;
  if (state === 'speaking' && analyser) {
    analyser.getByteTimeDomainData(tbuf);
    let s = 0; for (const v of tbuf) { const d = (v - 128) / 128; s += d * d; }
    lvl = Math.min(1, Math.sqrt(s / tbuf.length) * 3);
  } else if (state === 'listening') lvl = Math.min(1, inLevel);
  outLevel += (lvl - outLevel) * 0.3;
  orb.style.setProperty('--lvl', outLevel.toFixed(3));
  requestAnimationFrame(loop);
})();

// ---------- Session control ----------
orb.onclick = async () => {
  showError('');
  if (!active) {
    try { await startMic(); } catch (e) { return showError('Microphone unavailable: ' + e.message); }
    await window.api.startSession();
    active = true; replyDone = true; vad.speaking = false; vad.pre = [];
    setState('listening');
  } else {
    active = false; stopPlayback(); stopMic();
    await window.api.stopSession();
    setState('idle'); $('caption').textContent = '';
  }
};

window.api.onState((s) => { if (active && s !== 'speaking') setState(s); });
window.api.onTranscript(({ role, text }) => {
  const c = $('caption'); c.textContent = '';
  if (role === 'user') { const u = document.createElement('span'); u.className = 'u'; u.textContent = 'You: ' + text; c.append(u); }
  else c.textContent = text;
});
window.api.onAudio(({ data }) => { replyDone = false; enqueue(data); });
window.api.onReplyDone(() => { replyDone = true; if (!playing && !queue.length && active) setState('listening'); });
window.api.onError((m) => { showError(m); if (active) setState('listening'); });

// ---------- Session history ----------
const fmt = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
async function refreshList() {
  const list = await window.api.listSessions();
  const ul = $('sessionList'); ul.textContent = '';
  for (const s of list) {
    const li = document.createElement('li');
    li.innerHTML = '<div class="t"></div><small></small>';
    li.firstChild.textContent = s.title; li.lastChild.textContent = `${fmt(s.startedAt)} · ${s.turns} turn${s.turns === 1 ? '' : 's'}`;
    li.onclick = () => openSession(s.id);
    ul.append(li);
  }
}
window.api.onSessionsChanged(refreshList);

const urls = [];
async function audioEl(id, file) {
  const bytes = await window.api.getAudio(id, file);
  const url = URL.createObjectURL(new Blob([bytes], { type: file.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg' }));
  urls.push(url);
  const a = document.createElement('audio'); a.controls = true; a.src = url; return a;
}
async function openSession(id) {
  const s = await window.api.getSession(id);
  urls.splice(0).forEach(URL.revokeObjectURL);
  $('detailTitle').textContent = s.title; $('delBtn').onclick = async () => { if (confirm('Delete this session and its audio?')) { await window.api.deleteSession(id); closeDetail(); refreshList(); } };
  const box = $('turns'); box.textContent = '';
  for (const t of s.turns) {
    const d = document.createElement('div'); d.className = 'turn';
    const add = (cls, text) => { const e = document.createElement(cls === 'who' ? 'div' : 'p'); e.className = cls === 'who' ? 'who' : ''; e.textContent = text; d.append(e); };
    add('who', 'You'); add('p', t.user.text); if (t.user.audio) d.append(await audioEl(id, t.user.audio));
    add('who', 'Assistant'); add('p', t.assistant.text);
    for (const r of t.assistant.audio) d.append(await audioEl(id, r.file));
    if (t.interrupted) add('p', 'Interrupted');
    box.append(d);
  }
  document.body.classList.add('detail'); $('detail').hidden = false;
}
function closeDetail() { document.body.classList.remove('detail'); $('detail').hidden = true; urls.splice(0).forEach(URL.revokeObjectURL); }
$('backBtn').onclick = closeDetail;

// ---------- Settings ----------
const get = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
$('settingsBtn').onclick = () => {
  for (const el of $('settingsForm').elements) if (el.name) el.value = get(cfg, el.name) ?? '';
  $('settings').showModal();
};
$('settingsForm').onsubmit = async (e) => {
  if (e.submitter?.value !== 'save') return;
  const next = structuredClone(cfg);
  for (const el of $('settingsForm').elements) {
    if (!el.name) continue;
    const keys = el.name.split('.'); let o = next; keys.slice(0, -1).forEach((k) => (o = o[k]));
    o[keys.at(-1)] = el.type === 'number' ? Number(el.value) : el.value;
  }
  cfg = await window.api.setConfig(next);
};

(async () => { cfg = await window.api.getConfig(); setState('idle'); refreshList(); })();
