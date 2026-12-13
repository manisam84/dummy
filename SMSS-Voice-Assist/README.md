# SMSS-Voice-Assist (desktop)

A Claude-style desktop app for talking to a **local model**. No chat box: you speak, your voice is streamed live,
and the answer comes back as audio. Every session stores your recorded audio and the assistant's spoken audio
(plus transcripts) on disk, and you can replay it from the sidebar.

```
mic → VAD → live PCM chunks → STT → streaming LLM → sentence splitter → TTS → audio queue → speakers
                                                         (TTS starts on the first sentence, not the full reply)
```

## Run
```
npm install
npm start
```
The window follows the Claude desktop layout. In the composer:
- **Live** (waveform): hands-free streaming conversation. Speak naturally; talking over the assistant interrupts it.
- **Text box**: type a message and press Enter (Shift+Enter for a new line). The reply appears as text on screen: a text message never calls speech-to-text or text-to-speech, only the LLM.
- **Microphone**: dictate. Press it to start and again to stop; the transcribed voice then appears in the text box so you can edit it and send. (Pressing send while recording sends the recording as-is.) The original audio is still saved with the turn.
- **+**: attach files or photos (images and text files go to the model; an audio file is sent as your spoken request). Ctrl+U also works.
- **Thinking** (footer): Off / Low / Medium / High, sent to the LLM as `reasoning_effort`.
Replies are always spoken; each turn is saved to the session and shows in the sidebar.

Try it without any models: `npm run mock` (fake STT/LLM/TTS on :8099), then set all three URLs in ⚙ Settings
to `http://localhost:8099/...`. `npm test` runs the pipeline tests.

## Backends (⚙ Settings)
All three use OpenAI-compatible HTTP APIs, so you can mix and match local servers:

| Stage | Default URL | Examples |
|---|---|---|
| STT `POST /v1/audio/transcriptions` | `localhost:8080` | whisper.cpp server, faster-whisper-server |
| LLM `POST /v1/chat/completions` (SSE) | `localhost:11434` | Ollama, LM Studio, llama.cpp |
| TTS `POST /v1/audio/speech` | `localhost:8880` | Kokoro-FastAPI, Piper/openedai-speech |

In Settings each endpoint has a **Preset** menu (Ollama, LM Studio, llama.cpp, vLLM, whisper.cpp, Speaches, Kokoro, openedai-speech) that fills the URL and model,
and a **Test connection** button that checks the unsaved values: the LLM test lists the server's models (they autocomplete in the Model field) and warns if your model isn't installed;
the STT and TTS tests send a real request. Saved changes apply immediately, no restart. If a server is down during a conversation, the error names the URL that failed.

If your model is a true speech-to-speech model with its own protocol, replace `src/pipeline.js` (three small functions).

## Session storage
`<userData>/sessions/<id>/` — `session.json` plus `turnN-user.wav` and `turnN-replyK.*`. Config: `<userData>/config.json`.
(Linux: `~/.config/smss-voice-assist`.)

## Windows build
- **Installer (.exe):** run the "Build SMSS-Voice-Assist (Windows)" GitHub Action (Actions tab -> Run workflow, or any push touching this folder), then download `SMSS-Voice-Assist-Setup-<version>.exe` from the run's artifacts. Or on a Windows machine: `npm install && npm run dist`.
- **Portable zip:** `npm run dist:portable` -> unzip and run `SMSS-Voice-Assist.exe`.
- The build is unsigned, so Windows SmartScreen shows "Windows protected your PC": choose More info -> Run anyway.

**Versioning:** builds are numbered `<major>.<minor>.<build>` (major/minor in `package.json`). The build number is kept in `build-number.txt`; every `npm run dist` / `dist:portable` increases it by one, so each build gets a new version. Commit the file after building. CI builds use the committed value. The version appears in the file name and next to the app name in the sidebar.

**Debugging** (sidebar, and Settings → Debugging): choose a log level (Error / Warn / Info / Debug). Debug records every request and response, headers and bodies, in the log file (audio is summarized and API keys are masked). The **Request dashboard** lists the last 10 HTTP requests with stage, status and duration; click a row to see the request sent and the response received.

**Slow first reply?** The dashboard's *First token* column and each request's timeline show where the time goes: `response headers`, `first reasoning token` (a thinking model is reasoning before it answers) and `first answer token`. Two common causes: the local server was unloading an idle model (the app now warms the model at start, when you open the mic or start typing, and after saving settings), or a reasoning model is thinking. Keep **Thinking** set to Off for fast voice replies (the default).

**Logs:** `<userData>/logs/app.log` (Settings → Open log file, or View log on an error). It records each stage with timings and the underlying network error (e.g. ECONNREFUSED). Audio and API keys are never logged.

**Conversation memory:** each request carries the system prompt plus the last 10 turns, capped at 8000 characters of history (Settings → LLM). This keeps replies fast and stops a small context window from silently dropping the start of the chat.

**Settings:** click SMSS at the bottom of the sidebar for a menu: *Model settings* (endpoints), *Configuration* (context, thinking, system prompt, voice detection) and *Debugging* (log level, request dashboard, log file). Change requests are listed in [CHANGES.md](CHANGES.md).

**Bugs:** reported bugs and their regression tests are listed in [BUGS.md](BUGS.md).
