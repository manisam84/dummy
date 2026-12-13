// Speech in -> text -> streamed LLM tokens -> sentence chunks -> speech out.
// Pure functions over fetch so they can be tested without Electron.

function pcm16ToWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// ---- request tracing (feeds the Debugging dashboard and debug log) ----
let tracer = null;
const setTracer = (t) => { tracer = t; };
const CAP = 20000;
const cap = (t) => (t.length > CAP ? t.slice(0, CAP) + `\n…[truncated, ${t.length - CAP} more chars]` : t);

// JSON for display: long strings (base64 images etc.) are shortened, keys are never shown.
function showJson(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === 'string' && v.length > 400 ? `${v.slice(0, 80)}…[+${v.length - 80} chars]` : v), 2);
}
function showHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) out[k.toLowerCase()] = /^(authorization|x-api-key)$/i.test(k) ? String(v).replace(/(\S+\s+)?.+/, '$1***') : String(v);
  return out;
}

// Node reports refused connections as AggregateError (one entry per address tried), so the code is nested.
const netCode = (e) => e?.cause?.code || e?.cause?.errors?.find((x) => x.code)?.code || e?.code || e?.errors?.find((x) => x.code)?.code || '';

const LABEL = { stt: 'speech-to-text', llm: 'the LLM', 'llm-models': 'the LLM', 'llm-warmup': 'the LLM', tts: 'text-to-speech' };

// fetch with tracing and a friendly error when the server isn't reachable.
// The trace record is attached to the response as res.rec.
async function call(stage, url, init, reqBody = '') {
  const rec = tracer?.start({ stage, method: init.method || 'GET', url, reqHeaders: showHeaders(init.headers), reqBody: cap(reqBody) });
  try {
    const res = await fetch(url, init);
    rec?.response(res.status, res.statusText, Object.fromEntries(res.headers.entries()));
    res.rec = rec;
    return res;
  } catch (e) {
    rec?.end(e);
    if (init.signal?.aborted) throw e;
    throw new Error(`Cannot reach ${LABEL[stage]} at ${url} (${netCode(e) || e.cause?.message || e.message}). Is the server running? Check Settings.`);
  }
}

async function assertOk(res, what) {
  if (res.ok) return;
  const body = await res.text().catch(() => '');
  const err = new Error(`${what} failed (${res.status}): ${body.slice(0, 200)}`);
  res.rec?.body(body); res.rec?.end(err);
  throw err;
}

async function transcribe(cfg, wav, signal) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', cfg.model);
  if (cfg.language) form.append('language', cfg.language);
  form.append('response_format', 'json');
  const summary = `multipart/form-data\n  file: speech.wav (audio/wav, ${wav.length} bytes)\n  model: ${cfg.model}\n  language: ${cfg.language || '(auto)'}\n  response_format: json`;
  const res = await call('stt', cfg.url, { method: 'POST', body: form, signal }, summary);
  await assertOk(res, 'Speech-to-text');
  const raw = await res.text();
  res.rec?.body(raw); res.rec?.end();
  return (JSON.parse(raw).text || '').trim();
}

// Thinking level -> request fields. "Off" must be sent explicitly: leaving the field out lets
// reasoning models (qwen3, deepseek-r1, gpt-oss ...) think by default, which is the slow path.
//   reasoning_effort      OpenAI-style: Ollama, LM Studio, vLLM ("none" | low | medium | high)
//   chat_template_kwargs  llama.cpp server, vLLM ({ enable_thinking: bool })
//   none                  send nothing
function thinkingParams(cfg) {
  const t = cfg.thinking, mode = cfg.thinkingParam || 'reasoning_effort';
  if (!t || mode === 'none') return {};
  if (mode === 'chat_template_kwargs') return { chat_template_kwargs: { enable_thinking: t !== 'off' } };
  return { reasoning_effort: t === 'off' ? 'none' : t };
}

// Yields text deltas from an OpenAI-style SSE stream.
async function* streamChat(cfg, messages, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const body = { model: cfg.model, messages, stream: true, ...thinkingParams(cfg) };
  const res = await call('llm', cfg.url, { method: 'POST', headers, signal, body: JSON.stringify(body) }, showJson(body));
  await assertOk(res, 'LLM');
  const decoder = new TextDecoder();
  let buf = '', text = '', sawReasoning = false;
  try {
    for await (const chunk of res.body) {
      const piece = decoder.decode(chunk, { stream: true });
      res.rec?.chunk(piece);
      buf += piece;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { res.rec?.note(`assembled reply: ${text}`); res.rec?.end(); return; }
        try {
          const d = JSON.parse(data).choices?.[0]?.delta || {};
          if (!sawReasoning && (d.reasoning || d.reasoning_content) && !text) { sawReasoning = true; res.rec?.mark('first reasoning token'); }
          if (d.content) { if (!text) res.rec?.mark('first answer token'); text += d.content; yield d.content; }
        } catch { /* partial/keepalive line */ }
      }
    }
    res.rec?.note(`assembled reply: ${text}`); res.rec?.end();
  } catch (e) {
    res.rec?.end(e);     // aborted (interrupt) or connection dropped mid-stream
    throw e;
  } finally {
    res.rec?.end();      // consumer stopped early (e.g. barge-in)
  }
}

// Groups a token stream into speakable sentences so TTS can start early.
// A boundary is .!?... (plus closing quotes) followed by whitespace, once the
// chunk is at least MIN chars (short bits like "Hi." merge with the next one).
async function* sentences(tokens, MIN = 12) {
  let buf = '';
  for await (const t of tokens) {
    buf += t;
    for (;;) {
      const re = /[.!?\u2026]+["')\]]*\s/g;
      let m, cut = -1;
      while ((m = re.exec(buf))) {
        const end = m.index + m[0].length;
        if (end - 1 >= MIN) { cut = end; break; }
      }
      if (cut < 0) break;
      yield buf.slice(0, cut).trim();
      buf = buf.slice(cut);
    }
  }
  if (buf.trim()) yield buf.trim();
}

async function synthesize(cfg, text, signal) {
  const body = { model: cfg.model, voice: cfg.voice, input: text, response_format: cfg.format };
  const res = await call('tts', cfg.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify(body) }, showJson(body));
  await assertOk(res, 'Text-to-speech');
  const mime = res.headers.get('content-type') || `audio/${cfg.format}`;
  const data = Buffer.from(await res.arrayBuffer());
  res.rec?.body(`[binary audio: ${mime}, ${data.length} bytes]`); res.rec?.end();
  return { data, mime, ext: cfg.format };
}

// Loads the model into memory (local servers unload idle models) so the first real request isn't a cold start.
async function warmLLM(cfg) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const body = { model: cfg.model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false, ...thinkingParams(cfg) };
  const res = await call('llm-warmup', cfg.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) }, showJson(body));
  const raw = await res.text(); res.rec?.body(raw); res.rec?.end(res.ok ? undefined : new Error(`HTTP ${res.status}`));
  if (!res.ok) throw new Error(`LLM warm-up failed (${res.status})`);
}

// "Test connection" for Settings. Uses the unsaved form values.
async function testEndpoint(kind, cfg) {
  const t = Date.now(), signal = AbortSignal.timeout(15000);
  const done = (r) => ({ ok: true, ms: Date.now() - t, ...r });
  try {
    if (!/^https?:\/\//.test(cfg.url || '')) throw new Error('URL must start with http:// or https://');
    if (kind === 'stt') {
      await transcribe(cfg, pcm16ToWav(Buffer.alloc(16000 * 2)), signal);   // 1 s of silence
      return done({ detail: 'Transcription endpoint responded' });
    }
    if (kind === 'tts') {
      const a = await synthesize(cfg, 'Testing.', signal);
      return done({ detail: `Synthesized ${Math.round(a.data.length / 1024)} KB of ${a.mime}` });
    }
    let models = [];
    try {
      const res = await call('llm-models', new URL('/v1/models', cfg.url).href, { signal, headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {} });
      const raw = await res.text(); res.rec?.body(raw); res.rec?.end(res.ok ? undefined : new Error(`HTTP ${res.status}`));
      if (res.ok) models = (JSON.parse(raw).data || []).map((m) => m.id).filter(Boolean);
    } catch (e) { if (/Cannot reach/.test(e.message)) throw e; }
    if (!models.length) {                                                      // no model list: try a real 1-token call
      for await (const _ of streamChat(cfg, [{ role: 'user', content: 'hi' }], signal)) break;
    }
    const warn = models.length && !models.includes(cfg.model) ? `Model "${cfg.model}" not found on the server.` : '';
    return done({ models, warn, detail: models.length ? `${models.length} model(s) available` : 'LLM responded' });
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? 'Timed out after 15 s' : e.message };
  }
}

// Probes the usual local ports for an OpenAI-compatible LLM server (GET /v1/models).
const LLM_CANDIDATES = [
  [11434, 'Ollama'], [1234, 'LM Studio'], [8080, 'llama.cpp / LocalAI'], [8081, 'llama.cpp'],
  [8000, 'vLLM'], [5000, 'text-generation-webui'], [1337, 'Jan'],
];
async function detectLLMServers(candidates = LLM_CANDIDATES, host = 'localhost') {
  const probe = async ([port, name]) => {
    try {
      const res = await fetch(`http://${host}:${port}/v1/models`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return null;
      const models = ((await res.json()).data || []).map((m) => m.id).filter(Boolean);
      return { name, port, url: `http://${host}:${port}/v1/chat/completions`, models };
    } catch { return null; }
  };
  return (await Promise.all(candidates.map(probe))).filter(Boolean);
}

module.exports = { thinkingParams, warmLLM, setTracer, detectLLMServers, testEndpoint, pcm16ToWav, transcribe, streamChat, sentences, synthesize };
