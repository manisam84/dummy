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

async function assertOk(res, what) {
  if (res.ok) return;
  const body = await res.text().catch(() => '');
  throw new Error(`${what} failed (${res.status}): ${body.slice(0, 200)}`);
}

async function transcribe(cfg, wav, signal) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', cfg.model);
  if (cfg.language) form.append('language', cfg.language);
  form.append('response_format', 'json');
  const res = await fetch(cfg.url, { method: 'POST', body: form, signal });
  await assertOk(res, 'Speech-to-text');
  const json = await res.json();
  return (json.text || '').trim();
}

// Yields text deltas from an OpenAI-style SSE stream.
async function* streamChat(cfg, messages, signal) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: cfg.model, messages, stream: true,
      ...(cfg.thinking && cfg.thinking !== 'off' ? { reasoning_effort: cfg.thinking } : {}),
    }),
  });
  await assertOk(res, 'LLM');
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) yield delta;
      } catch { /* partial/keepalive line */ }
    }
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
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ model: cfg.model, voice: cfg.voice, input: text, response_format: cfg.format }),
  });
  await assertOk(res, 'Text-to-speech');
  const mime = res.headers.get('content-type') || `audio/${cfg.format}`;
  return { data: Buffer.from(await res.arrayBuffer()), mime, ext: cfg.format };
}

module.exports = { pcm16ToWav, transcribe, streamChat, sentences, synthesize };
