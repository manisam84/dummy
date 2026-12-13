const assert = require('assert');
const { createServer, tone } = require('./mock-backend');
const { pcm16ToWav, transcribe, streamChat, sentences, synthesize } = require('../src/pipeline');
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

  srv.close();
  console.log('all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
