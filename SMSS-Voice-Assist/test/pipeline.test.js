const assert = require('assert');
const { createServer, tone } = require('./mock-backend');
const { detectLLMServers, testEndpoint, pcm16ToWav, transcribe, streamChat, sentences, synthesize } = require('../src/pipeline');
const { SessionStore } = require('../src/sessions');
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

  srv.close();
  console.log('all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
