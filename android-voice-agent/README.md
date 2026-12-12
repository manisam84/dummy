# Llama Voice (Android)

Native Android voice agent. Talk → on-device speech recognition → your Llama server (OpenAI-compatible, streaming) → spoken reply, sentence by sentence. Tap during a reply to interrupt; hands-free mode re-listens automatically.

## Build
- **Android Studio:** open this folder, press Run (it generates the Gradle wrapper).
- **CLI:** `gradle assembleDebug` (JDK 17 + Android SDK) → `app/build/outputs/apk/debug/app-debug.apk`.
- **GitHub Actions:** run the "Build Android APK" workflow and download the artifact, then sideload it.

## Llama on the phone
In Termux: `pkg install llama-cpp`, then `llama-server -m model.gguf --port 8080`.
Ollama: URL `http://localhost:11434/v1` and set the model name.
Open ⚙ in the app, set the URL, tap Test, then 🎤. Cleartext HTTP is allowed so `http://localhost` works.
