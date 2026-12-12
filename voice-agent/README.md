# Llama Voice Agent

A single-file web app (`index.html`) that turns a Llama server running on your phone into a hands-free voice assistant.
Speech → text and text → speech use your browser's built-in engines; the model call goes to an OpenAI-compatible endpoint, with streaming. Replies are spoken sentence by sentence as they arrive.

## Run Llama on the phone (Android + Termux)

Install Termux from F-Droid, then:

```sh
pkg install llama-cpp python        # or build llama.cpp yourself
# download any small GGUF, e.g. Llama 3.2 3B Instruct Q4_K_M
llama-server -m llama-3.2-3b-instruct-q4_k_m.gguf --port 8080
```

Ollama also works (`ollama serve`, URL `http://localhost:11434/v1`, set the model name, and `export OLLAMA_ORIGINS=*`).

## Run the app

```sh
cd voice-agent && python -m http.server 8000
```

Open `http://localhost:8000` in **Chrome on the phone** (needed for speech recognition; localhost counts as a secure context so the mic works).
Tap ⚙︎ to set the server URL, hit **Test connection**, then tap 🎤.
Tap the button while it's speaking to interrupt. "Add to Home screen" to use it like an app.

Llama on another machine instead? Use `http://<its-ip>:8080/v1` (start with `--host 0.0.0.0`); the page must then be served over HTTPS or from localhost for the mic.
