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
    memoryTurns: 10,                    // past turns sent with each request (0 = no memory)
    memoryChars: 8000,                  // cap on history text (~2000 tokens); oldest turns are dropped first
    thinking: 'off',                    // off | low | medium | high
    thinkingParam: 'reasoning_effort',  // how the level is sent: reasoning_effort | chat_template_kwargs | none
    system:
      'You are a voice assistant. Your replies are spoken aloud, so answer in short, natural sentences. No markdown, lists, or emoji.',
  },
  tts: { url: 'http://localhost:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart', format: 'wav' },
  debug: { level: 'info' },   // error | warn | info | debug (debug logs the entire request/response trace)
  vad: { threshold: 0.015, silenceMs: 900 },
};

// One-click starting points for common local servers (shown in Settings).
const PRESETS = {
  stt: {
    'whisper.cpp server': { url: 'http://localhost:8080/v1/audio/transcriptions', model: 'whisper-1' },
    'Speaches / faster-whisper': { url: 'http://localhost:8000/v1/audio/transcriptions', model: 'Systran/faster-whisper-small' },
  },
  llm: {
    Ollama: { url: 'http://localhost:11434/v1/chat/completions', model: 'llama3.2' },
    'LM Studio': { url: 'http://localhost:1234/v1/chat/completions', model: 'local-model' },
    'llama.cpp server': { url: 'http://localhost:8081/v1/chat/completions', model: 'local-model' },
    vLLM: { url: 'http://localhost:8000/v1/chat/completions', model: 'meta-llama/Llama-3.2-3B-Instruct' },
  },
  tts: {
    'Kokoro-FastAPI': { url: 'http://localhost:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart' },
    'openedai-speech': { url: 'http://localhost:8000/v1/audio/speech', model: 'tts-1', voice: 'alloy' },
  },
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
    return merge(structuredClone(DEFAULTS), JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')));
  } catch {
    return structuredClone(DEFAULTS);
  }
}

function save(dir, cfg) {
  const merged = merge(structuredClone(DEFAULTS), cfg);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(merged, null, 2));
  return merged;
}

module.exports = { PRESETS, DEFAULTS, load, save };
