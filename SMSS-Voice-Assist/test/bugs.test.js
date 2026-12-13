// One regression test per reported bug. IDs match BUGS.md. Run: npm test
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer, tone } = require('./mock-backend');
const pipeline = require('../src/pipeline');
const turnMod = require('../src/turn');
const config = require('../src/config');
const log = require('../src/log');
const { SessionStore } = require('../src/sessions');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'va-bug-'));
const logFile = log.init(tmp());
log.setLevel('error');                                   // keep test output quiet

// A server that records every request path + JSON body, answering all three API shapes.
function recordingServer() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const parts = []; req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(parts);
      let body = null; try { body = JSON.parse(raw.toString()); } catch { /* multipart / empty */ }
      hits.push({ path: req.url, body });
      if (req.url === '/v1/audio/transcriptions') { res.setHeader('Content-Type', 'application/json'); return res.end('{"text":"hello there"}'); }
      if (req.url === '/v1/audio/speech') { res.setHeader('Content-Type', 'audio/wav'); return res.end(require('./mock-backend').wav(tone(200))); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Four. It is four.' } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, hits, base: `http://localhost:${srv.address().port}` })));
}

// Runs one turn through the real turn pipeline; returns what the UI would have received.
async function runTurn({ base, opts, pcm = Buffer.alloc(0), thinking = 'off', cfgPatch = {} }) {
  const cfg = config.load(tmp());
  cfg.stt.url = base + '/v1/audio/transcriptions';
  cfg.llm.url = base + '/v1/chat/completions'; cfg.llm.thinking = thinking; Object.assign(cfg.llm, cfgPatch);
  cfg.tts.url = base + '/v1/audio/speech';
  const store = new SessionStore(tmp()), sess = store.create(), events = [];
  const turn = turnMod.newTurn({ sess, pcm, opts, cfg });
  await turnMod.processTurn(turn, { pcm, opts, cfg, sess, store, send: (ch, p) => events.push([ch, p]), log, signal: undefined });
  store.addTurn(sess, turn);
  return { turn, events, saved: store.get(sess.id), store, sess };
}

const tests = [];
const bug = (id, title, fn) => tests.push({ id, title, fn });

// ---------------------------------------------------------------------------------------------
bug('BUG-001', 'Unreachable server shows only "fetch failed" (no stage, URL or cause)', async () => {
  // a port that was just free and now has no listener -> a real ECONNREFUSED (fetch blocks some ports like 9 outright)
  const probe = http.createServer(); await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port; await new Promise((r) => probe.close(r));
  const dead = `http://127.0.0.1:${deadPort}`;
  const err = await pipeline.transcribe({ url: dead + '/v1/audio/transcriptions', model: 'm' }, Buffer.alloc(100)).catch((e) => e);
  assert.match(err.message, new RegExp(`Cannot reach speech-to-text at http://127\\.0\\.0\\.1:${deadPort}/v1/audio/transcriptions`));
  assert.match(err.message, /ECONNREFUSED/, 'the underlying cause code must be in the message');
  assert.ok(!/^fetch failed$/.test(err.message));
  // "localhost" resolves to ::1 and 127.0.0.1, so Node nests the code inside an AggregateError
  const e3 = await pipeline.transcribe({ url: `http://localhost:${deadPort}/x`, model: 'm' }, Buffer.alloc(100)).catch((e) => e);
  assert.match(e3.message, /ECONNREFUSED/);
  // also when the failure happens mid-turn, the turn pipeline surfaces the same message
  const { base, srv } = await recordingServer();
  const e2 = await runTurn({ base, opts: { text: 'hi' }, cfgPatch: { url: dead + '/v1/chat/completions' } }).catch((e) => e);
  assert.match(e2.message, new RegExp(`Cannot reach the LLM at http://127\\.0\\.0\\.1:${deadPort}`));
  // and it reaches the log file with its cause, so it can be debugged afterwards
  log.setLevel('error'); log.error('turn failed', e2);
  assert.match(fs.readFileSync(logFile, 'utf8'), /Cannot reach the LLM/);
  srv.close();
});

bug('BUG-002', 'Text input must not call speech-to-text or text-to-speech; reply is shown as text', async () => {
  const { srv, hits, base } = await recordingServer();
  const r = await runTurn({ base, opts: { text: 'What is two plus two?' } });
  assert.deepStrictEqual(hits.map((h) => h.path), ['/v1/chat/completions'], 'only the LLM may be called');
  assert.strictEqual(r.events.filter(([c]) => c === 'audio').length, 0, 'no audio is sent to the UI');
  const shown = r.events.filter(([c, p]) => c === 'transcript' && p.role === 'assistant').at(-1)[1].text;
  assert.strictEqual(shown, 'Four. It is four.');          // full text, not split into spoken sentences
  assert.deepStrictEqual(r.turn.assistant.audio, []);
  assert.strictEqual(r.turn.user.audio, null);
  assert.strictEqual(r.saved.turns[0].assistant.text, 'Four. It is four.');   // captured in the session
  assert.strictEqual(r.saved.turns[0].source, 'text');
  // dictated text (voice already transcribed earlier) is also text-in: recording is kept, STT not repeated
  hits.length = 0;
  const d = await runTurn({ base, opts: { text: 'edited dictation', source: 'dictation' }, pcm: Buffer.alloc(32000) });
  assert.deepStrictEqual(hits.map((h) => h.path), ['/v1/chat/completions']);
  assert.ok(d.turn.user.audio, 'the original recording is still saved with the turn');
  // control: a voice turn DOES use all three services
  hits.length = 0;
  await runTurn({ base, opts: {}, pcm: Buffer.alloc(32000) });
  assert.deepStrictEqual([...new Set(hits.map((h) => h.path))].sort(), ['/v1/audio/speech', '/v1/audio/transcriptions', '/v1/chat/completions']);
  srv.close();
});

bug('BUG-003', 'Thinking = Off was not sent to the model (field omitted, so reasoning models kept thinking)', async () => {
  const { srv, hits, base } = await recordingServer();
  const sent = async (opts, thinking) => { hits.length = 0; await runTurn({ base, opts, thinking }); return hits.find((h) => h.path === '/v1/chat/completions').body; };
  assert.strictEqual((await sent({ text: 'x' }, 'off')).reasoning_effort, 'none');            // saved setting is Off
  assert.strictEqual((await sent({ text: 'x', thinking: 'high' }, 'off')).reasoning_effort, 'high'); // footer selector wins
  assert.strictEqual((await sent({ text: 'x', thinking: 'off' }, 'high')).reasoning_effort, 'none');
  assert.strictEqual((await sent({ text: 'x', thinking: 'low' }, 'off')).reasoning_effort, 'low');
  // alternative parameter styles
  hits.length = 0; await runTurn({ base, opts: { text: 'x', thinking: 'off' }, cfgPatch: { thinkingParam: 'chat_template_kwargs' } });
  assert.deepStrictEqual(hits[0].body.chat_template_kwargs, { enable_thinking: false });
  hits.length = 0; await runTurn({ base, opts: { text: 'x', thinking: 'off' }, cfgPatch: { thinkingParam: 'none' } });
  assert.ok(!('reasoning_effort' in hits[0].body) && !('chat_template_kwargs' in hits[0].body));
  // the warm-up request must not make the model think either
  hits.length = 0; await pipeline.warmLLM({ url: base + '/v1/chat/completions', model: 'm', thinking: 'off' });
  assert.strictEqual(hits[0].body.reasoning_effort, 'none');
  srv.close();
});

bug('BUG-004', 'LLM request took 24 s (cold model + default thinking); mitigations and diagnostics', async () => {
  // a) thinking is Off by default for new installs
  assert.strictEqual(config.DEFAULTS.llm.thinking, 'off');
  // b) warm-up loads the model with a tiny request before the real one
  const { srv, hits, base } = await recordingServer();
  await pipeline.warmLLM({ url: base + '/v1/chat/completions', model: 'm', thinking: 'off' });
  assert.strictEqual(hits[0].body.max_tokens, 1);
  assert.strictEqual(hits[0].body.stream, false);
  srv.close();
  // c) the request timeline separates "model is reasoning" from "model is slow to answer"
  const slow = http.createServer((req, res) => {
    req.resume(); res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'thinking...' } }] })}\n\n`);
    setTimeout(() => { res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Done.' } }] })}\n\ndata: [DONE]\n\n`); }, 120);
  });
  await new Promise((r) => slow.listen(0, r));
  const marks = [];
  pipeline.setTracer({ start: () => ({ response() {}, chunk() {}, body() {}, note() {}, end() {}, mark: (l) => marks.push(l) }) });
  for await (const _ of pipeline.streamChat({ url: `http://localhost:${slow.address().port}/x`, model: 'm' }, [])) { /* drain */ }
  pipeline.setTracer(null); slow.close();
  assert.deepStrictEqual(marks, ['first reasoning token', 'first answer token']);
});

bug('BUG-005', 'Session "..." menu button was visible when there was no session (hidden attribute overridden by CSS)', async () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /id="menuBtn"[^>]*hidden/);           // starts hidden until a session is open
});

bug('BUG-006', 'Conversation history was sent to the model without any limit', async () => {
  const { srv, hits, base } = await recordingServer();
  const mkSess = (n, len = 50) => ({ id: 's', turns: Array.from({ length: n }, (_, i) => ({ id: i + 1, user: { text: `q${i + 1} ` + 'x'.repeat(len) }, assistant: { text: `a${i + 1} ` + 'y'.repeat(len) } })) });
  const cfg = config.load(tmp());
  // config objects must not share state with the defaults (mutating one must not leak into the next load)
  const probe = config.load(tmp()); probe.llm.memoryTurns = 99;
  assert.strictEqual(config.load(tmp()).llm.memoryTurns, 10);
  assert.strictEqual(config.DEFAULTS.llm.memoryTurns, 10);
  // defaults: system prompt + at most 10 past turns, newest kept, oldest dropped
  let msgs = turnMod.historyMessages(cfg, mkSess(30));
  assert.strictEqual(msgs[0].role, 'system');
  assert.strictEqual(msgs.length, 1 + 2 * cfg.llm.memoryTurns);
  assert.match(msgs.at(-2).content, /^q30 /); assert.match(msgs[1].content, /^q21 /);
  // character budget: very long turns are dropped oldest-first, never the newest; system prompt always stays
  cfg.llm.memoryChars = 1000;
  msgs = turnMod.historyMessages(cfg, mkSess(10, 300));
  assert.ok(msgs.slice(1).reduce((n, m) => n + m.content.length, 0) <= 1000);
  assert.match(msgs.at(-2).content, /^q10 /); assert.strictEqual(msgs[0].role, 'system');
  // 0 turns = no memory
  cfg.llm.memoryTurns = 0;
  assert.strictEqual(turnMod.historyMessages(cfg, mkSess(5)).length, 1);
  // end to end: what the server actually receives after 25 past turns is bounded
  const store = new SessionStore(tmp()), sess = store.create();
  for (let i = 0; i < 25; i++) store.addTurn(sess, { id: i + 1, user: { text: `question ${i + 1}`, attachments: [] }, assistant: { text: `answer ${i + 1}`, audio: [] } });
  const live = store.get(sess.id);
  const c2 = config.load(tmp()); c2.llm.url = base + '/v1/chat/completions'; c2.llm.thinking = 'off';
  const opts = { text: 'latest question' };
  const turn = turnMod.newTurn({ sess: live, pcm: Buffer.alloc(0), opts, cfg: c2 });
  await turnMod.processTurn(turn, { pcm: Buffer.alloc(0), opts, cfg: c2, sess: live, store, send() {}, log, signal: undefined });
  const body = hits.find((h) => h.path === '/v1/chat/completions').body;
  assert.strictEqual(body.messages.length, 1 + 2 * c2.llm.memoryTurns + 1);   // system + 10 turns + the new message
  assert.strictEqual(body.messages.at(-1).content, 'latest question');
  assert.match(body.messages[1].content, /question 16/);                       // turns 1-15 were not sent
  srv.close();
});

// ---------------------------------------------------------------------------------------------
(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.id}  ${t.title}`); }
    catch (e) { failed++; console.log(`FAIL ${t.id}  ${t.title}\n     ${String(e.message).split('\n').join('\n     ')}`); }
  }
  console.log(failed ? `\n${failed} bug regression test(s) FAILED` : `\nall ${tests.length} bug regression tests passed`);
  process.exit(failed ? 1 : 0);
})();
