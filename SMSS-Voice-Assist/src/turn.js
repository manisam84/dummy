// One conversational turn: (speech -> text | typed text) -> LLM -> (spoken reply | text reply).
// Kept free of Electron so it can be tested directly (see test/bugs.test.js).
const path = require('path');
const pipeline = require('./pipeline');

const TEXT_EXT = /\.(txt|md|csv|json|log|js|ts|py|html|css|yml|yaml|xml|sh)$/i;
const safeName = (n) => path.basename(String(n)).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'file';

// Conversation memory. Sending the whole session makes every request slower, and a local model's context window
// (Ollama defaults to ~4K tokens) silently cuts off the oldest text, even the system prompt, once it overflows.
// So send the system prompt + the most recent turns, within a turn count AND a character budget (~4 chars/token).
// Oldest turns are dropped first; turns the assistant never answered (interrupted) are skipped.
function historyMessages(cfg, sess) {
  const maxTurns = cfg.llm.memoryTurns ?? 10;
  const maxChars = cfg.llm.memoryChars ?? 8000;
  let turns = maxTurns > 0 ? sess.turns.filter((t) => t.user.text && t.assistant.text).slice(-maxTurns) : [];
  const size = (t) => t.user.text.length + t.assistant.text.length;
  let total = turns.reduce((n, t) => n + size(t), 0);
  while (turns.length && total > maxChars) total -= size(turns.shift());
  const msgs = [{ role: 'system', content: cfg.llm.system }];
  for (const t of turns) msgs.push({ role: 'user', content: t.user.text }, { role: 'assistant', content: t.assistant.text });
  msgs.kept = turns.length;
  msgs.total = sess.turns.length;
  return msgs;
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

function newTurn({ sess, pcm, opts, cfg }) {
  const typed = typeof opts.text === 'string';          // text box / dictation: no speech-to-text needed
  return {
    id: sess.turns.length + 1, at: Date.now(), source: opts.source || (typed ? 'text' : 'voice'),
    user: { audio: null, text: '', ms: Math.round((pcm.length / 2 / 16000) * 1000), attachments: [] },
    assistant: { audio: [], text: '' }, thinking: opts.thinking || cfg.llm.thinking,
  };
}

// Fills `turn` in as it goes, so a caller can still persist a partial/interrupted turn.
async function processTurn(turn, { pcm, opts, cfg, sess, store, send, log, signal }) {
  const { id } = turn;
  const typed = typeof opts.text === 'string';
  const atts = (opts.attachments || []).map((a) => ({ name: safeName(a.name), mime: a.mime || '', data: Buffer.from(a.data) }));
  const t0 = Date.now();

  let userText;
  if (typed) userText = opts.text.trim();               // typed text never goes through speech-to-text
  else {
    log.info(`turn ${id}: STT -> ${cfg.stt.url} (${turn.user.ms} ms of audio)`);
    userText = await pipeline.transcribe(cfg.stt, pipeline.pcm16ToWav(pcm), signal);
    log.info(`turn ${id}: STT ok in ${Date.now() - t0} ms, ${userText.length} chars`);
  }
  if (pcm.length) turn.user.audio = store.addFile(sess, `turn${id}-user.wav`, pipeline.pcm16ToWav(pcm));
  if (!userText) { send('state', 'idle'); return; }     // noise, nothing said
  turn.user.text = userText;
  atts.forEach((a, i) => turn.user.attachments.push({ name: a.name, mime: a.mime, file: store.addFile(sess, `turn${id}-att${i + 1}-${a.name}`, a.data) }));
  send('transcript', { role: 'user', text: userText, attachments: turn.user.attachments });

  const history = historyMessages(cfg, sess);
  log.info(`turn ${id}: context = system prompt + ${history.kept} of ${history.total} past turns (${history.slice(1).reduce((n, m) => n + m.content.length, 0)} chars)`);
  const messages = [...history, { role: 'user', content: buildUserContent(userText, atts) }];
  const llm = { ...cfg.llm, thinking: turn.thinking };
  log.info(`turn ${id}: thinking=${llm.thinking} -> sending ${JSON.stringify(pipeline.thinkingParams(llm)) || '{}'} (${llm.thinkingParam})`);
  log.info(`turn ${id}: LLM -> ${llm.url} model=${llm.model} attachments=${atts.length} mode=${typed ? 'text (no TTS)' : 'voice'}`);

  if (typed) {
    // Text in -> text out: stream tokens straight to the screen. No speech-to-text, no text-to-speech.
    let last = 0;
    for await (const tok of pipeline.streamChat(llm, messages, signal)) {
      if (!turn.assistant.text) log.info(`turn ${id}: first answer token after ${Date.now() - t0} ms`);
      turn.assistant.text += tok;
      if (Date.now() - last > 60) { last = Date.now(); send('transcript', { role: 'assistant', text: turn.assistant.text }); }
    }
    turn.assistant.text = turn.assistant.text.trim();
    send('transcript', { role: 'assistant', text: turn.assistant.text });
  } else {
    let n = 0;
    for await (const sentence of pipeline.sentences(pipeline.streamChat(llm, messages, signal))) {
      turn.assistant.text += (turn.assistant.text ? ' ' : '') + sentence;
      send('transcript', { role: 'assistant', text: turn.assistant.text });
      const t1 = Date.now();
      const audio = await pipeline.synthesize(cfg.tts, sentence, signal);
      log.info(`turn ${id}: TTS chunk ${n + 1} ok in ${Date.now() - t1} ms (${audio.data.length} bytes, ${audio.mime})`);
      const name = store.addFile(sess, `turn${id}-reply${++n}.${audio.ext}`, audio.data);
      turn.assistant.audio.push({ file: name, text: sentence });
      send('audio', { data: audio.data, mime: audio.mime });   // play while the LLM is still generating
    }
  }
  log.info(`turn ${id}: done in ${Date.now() - t0} ms, ${turn.assistant.audio.length} audio chunk(s)`);
  send('reply-done');
}

module.exports = { newTurn, processTurn, buildUserContent, safeName, historyMessages };
