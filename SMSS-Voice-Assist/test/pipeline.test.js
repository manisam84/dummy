const assert = require('assert');
const { createServer, tone } = require('./mock-backend');
const { detectLLMServers, testEndpoint, pcm16ToWav, transcribe, streamChat, sentences, synthesize } = require('../src/pipeline');
const { SessionStore } = require('../src/sessions');
const http = require('http');
const fs = require('fs'), os = require('os'), path = require('path');

(async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, r));
  const base = `http://localhost:${srv.address().port}`;

  const wav = pcm16ToWav(tone(300));
  assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(await transcribe({ url: base + '/v1/audio/transcriptions', model: 'x' }, wav), 'Hello, can you hear me?');

  const out = [];
  for await (const s of sentences(streamChat({ url: base + '/v1/chat/completions', model: 'x' }, []))) out.push(s);
  assert.deepStrictEqual(out, ['Yes, I can hear you loud and clear.', 'This is the mock model speaking.', 'How can I help today?']);

  const a = await synthesize({ url: base + '/v1/audio/speech', model: 'x', voice: 'v', format: 'wav' }, 'hi');
  assert.strictEqual(a.data.toString('ascii', 0, 4), 'RIFF');

  // errors surface with context
  await assert.rejects(transcribe({ url: base + '/nope', model: 'x' }, wav), /Speech-to-text failed \(404\)/);

  const store = new SessionStore(fs.mkdtempSync(path.join(os.tmpdir(), 'va-')));
  const s = store.create();
  store.addFile(s, 'turn1-user.wav', wav);
  store.addTurn(s, { id: 1, user: { audio: 'turn1-user.wav', text: 'hi there' }, assistant: { audio: [], text: 'hello' } });
  assert.strictEqual(store.list()[0].turns, 1);
  assert.throws(() => store.readAudio(s.id, '../session.json'), /bad file name/);
  assert.ok(store.readAudio(s.id, 'turn1-user.wav').equals(wav));

  const T = (kind, path, extra = {}) => testEndpoint(kind, { url: base + path, model: 'x', voice: 'v', format: 'wav', ...extra });
  assert.ok((await T('stt', '/v1/audio/transcriptions')).ok);
  assert.ok((await T('tts', '/v1/audio/speech')).ok);
  assert.ok((await T('llm', '/v1/chat/completions')).ok);               // mock has no /v1/models -> falls back to a 1-token call
  assert.match((await T('stt', '/nope')).error, /404/);
  assert.match((await testEndpoint('llm', { url: 'http://127.0.0.1:9/v1/chat/completions', model: 'x' })).error, /Cannot reach the LLM/);
  assert.match((await testEndpoint('llm', { url: 'localhost:11434', model: 'x' })).error, /must start with http/);

  const found = await detectLLMServers([[srv.address().port, 'Mock'], [9, 'Nothing']]);
  assert.deepStrictEqual(found.map((f) => [f.name, f.models[0]]), [['Mock', 'mock-model']]);
  assert.strictEqual(found[0].url, `http://localhost:${srv.address().port}/v1/chat/completions`);
  const t = await T('llm', '/v1/chat/completions', { model: 'other' });
  assert.match(t.warn, /not found/);

  const log = require('./../src/log');
  const lf = log.init(fs.mkdtempSync(path.join(os.tmpdir(), 'va-log-')));
  log.error('boom', Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:9' } }));
  log.info('auth Bearer sk-secret123');
  const text = fs.readFileSync(lf, 'utf8');
  assert.match(text, /ECONNREFUSED/);
  assert.ok(!text.includes('sk-secret123'));

  // request tracing for the Debugging dashboard
  const recs = [];
  require('../src/pipeline').setTracer({ start: (info) => { const r = { ...info, body: '', chunks: '', ended: 0 }; recs.push(r);
    return { response: (st) => { r.status = st; }, chunk: (t) => { r.chunks += t; }, body: (b) => { r.body = b; }, note: () => {}, mark: (l) => { (r.marks ||= []).push(l); }, end: (e) => { r.ended++; r.err = e; } }; } });
  await transcribe({ url: base + '/v1/audio/transcriptions', model: 'x' }, wav);
  for await (const _ of streamChat({ url: base + '/v1/chat/completions', model: 'x', apiKey: 'sk-secret999' }, [{ role: 'user', content: 'x'.repeat(1000) }])) { /* drain */ }
  await synthesize({ url: base + '/v1/audio/speech', model: 'x', voice: 'v', format: 'wav' }, 'hi');
  assert.deepStrictEqual(recs.map((r) => [r.stage, r.status]), [['stt', 200], ['llm', 200], ['tts', 200]]);
  assert.match(recs[0].reqBody, /speech\.wav/);
  assert.match(recs[0].body, /Hello, can you hear me/);
  assert.match(recs[1].chunks, /data:/);
  assert.ok(recs[1].reqHeaders.authorization.endsWith('***') && !JSON.stringify(recs[1]).includes('sk-secret999'));
  assert.ok(!recs[1].reqBody.includes('x'.repeat(500)));             // long strings are shortened in the display
  assert.match(recs[2].body, /binary audio/);
  assert.ok(recs.every((r) => r.ended >= 1));
  // slow reasoning model: timeline shows reasoning first, answer much later
  const slow = http.createServer((req, res) => {
    req.resume(); res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'hmm' } }] })}\n\n`);
    setTimeout(() => { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Four.' } }] })}\n\ndata: [DONE]\n\n`); res.end(); }, 150);
  });
  await new Promise((r) => slow.listen(0, r));
  recs.length = 0;
  let out2 = ''; for await (const t of streamChat({ url: `http://localhost:${slow.address().port}/x`, model: 'x' }, [])) out2 += t;
  assert.strictEqual(out2, 'Four.');
  assert.deepStrictEqual(recs[0].marks, ['first reasoning token', 'first answer token']);
  slow.close();
  recs.length = 0;
  await require('../src/pipeline').warmLLM({ url: base + '/v1/chat/completions', model: 'x' });
  assert.strictEqual(recs[0].stage, 'llm-warmup');
  require('../src/pipeline').setTracer(null);

  // Regression: Thinking = Off must be SENT to the model (omitting it lets reasoning models think by default)
  const bodies = [];
  const cap = http.createServer((req, res) => {
    const parts = []; req.on('data', (c) => parts.push(c));
    req.on('end', () => { bodies.push(JSON.parse(Buffer.concat(parts))); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: [DONE]\n\n'); });
  });
  await new Promise((r) => cap.listen(0, r));
  const sent = async (cfg) => { bodies.length = 0; for await (const _ of streamChat({ url: `http://localhost:${cap.address().port}/x`, model: 'm', ...cfg }, [])) { /* drain */ } return bodies[0]; };
  assert.strictEqual((await sent({ thinking: 'off' })).reasoning_effort, 'none');
  assert.strictEqual((await sent({ thinking: 'low' })).reasoning_effort, 'low');
  assert.strictEqual((await sent({ thinking: 'high' })).reasoning_effort, 'high');
  assert.deepStrictEqual((await sent({ thinking: 'off', thinkingParam: 'chat_template_kwargs' })).chat_template_kwargs, { enable_thinking: false });
  assert.deepStrictEqual((await sent({ thinking: 'high', thinkingParam: 'chat_template_kwargs' })).chat_template_kwargs, { enable_thinking: true });
  const nothing = await sent({ thinking: 'off', thinkingParam: 'none' });
  assert.ok(!('reasoning_effort' in nothing) && !('chat_template_kwargs' in nothing));
  await require('../src/pipeline').warmLLM({ url: `http://localhost:${cap.address().port}/x`, model: 'm', thinking: 'off' });
  assert.strictEqual(bodies.at(-1).reasoning_effort, 'none');          // warm-up must not trigger thinking either
  cap.close();

  srv.close();
  console.log('all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
