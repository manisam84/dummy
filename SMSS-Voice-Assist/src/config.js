// Settings live in <userData>/config.json. All three backends speak the
// de-facto OpenAI-compatible HTTP APIs, so Ollama, LM Studio, llama.cpp,
// whisper.cpp server, Kokoro-FastAPI, Piper wrappers, etc. all work.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  stt: { url: 'http://localhost:8080/v1/audio/transcriptions', model: 'whisper-1', language: '' },
  llm: {
    url: 'http://localhost:11434/v1/chat/completions',
    model: 'llama3.2',
    apiKey: '',
    thinking: 'medium',   // off | low | medium | high, sent as reasoning_effort
    system:
      'You are a voice assistant. Your replies are spoken aloud, so answer in short, natural sentences. No markdown, lists, or emoji.',
  },
  tts: { url: 'http://localhost:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart', format: 'wav' },
  vad: { threshold: 0.015, silenceMs: 900 },
};

function merge(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b || {})) {
    out[k] = a[k] && typeof a[k] === 'object' ? merge(a[k], b[k]) : b[k];
  }
  return out;
}

function load(dir) {
  try {
    return merge(DEFAULTS, JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')));
  } catch {
    return merge(DEFAULTS, {});
  }
}

function save(dir, cfg) {
  const merged = merge(DEFAULTS, cfg);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(merged, null, 2));
  return merged;
}

module.exports = { DEFAULTS, load, save };
