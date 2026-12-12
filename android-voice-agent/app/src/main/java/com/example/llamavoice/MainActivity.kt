package com.example.llamavoice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.*
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {
    private enum class S { IDLE, LISTENING, THINKING, SPEAKING }

    private lateinit var prefs: android.content.SharedPreferences
    private lateinit var log: LinearLayout
    private lateinit var scroll: ScrollView
    private lateinit var mic: Button
    private lateinit var status: TextView
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var recognizer: SpeechRecognizer? = null
    private var state = S.IDLE
    private val history = mutableListOf<Pair<String, String>>()
    private val pending = AtomicInteger(0)     // queued TTS utterances
    @Volatile private var streamDone = true
    @Volatile private var generation = 0       // bumped to cancel an in-flight request
    private var conn: HttpURLConnection? = null

    private val defSys = "You are a helpful voice assistant. Your replies are spoken aloud, so answer in short, " +
        "natural sentences. No markdown, lists, emojis or code blocks unless asked."

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        prefs = getSharedPreferences("cfg", Context.MODE_PRIVATE)
        buildUi()
        tts = TextToSpeech(this) { ok ->
            ttsReady = ok == TextToSpeech.SUCCESS
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(id: String?) {}
                override fun onError(id: String?) { utteranceEnded() }
                override fun onDone(id: String?) { utteranceEnded() }
            })
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
        if (!SpeechRecognizer.isRecognitionAvailable(this))
            note("No speech recognizer on this device. Install the Google app / Speech Services.")
        note("Tap the mic and talk. Tap again while it speaks to interrupt.\nServer: ${cfg("url", "http://localhost:8080/v1")}")
    }

    // ---------- UI ----------
    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()

    private fun buildUi() {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(12), dp(12), dp(12), dp(12)) }
        val top = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        status = TextView(this).apply { text = "🦙 idle"; textSize = 16f }
        top.addView(status, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        top.addView(Button(this).apply { text = "Clear"; setOnClickListener { history.clear(); log.removeAllViews() } })
        top.addView(Button(this).apply { text = "⚙"; setOnClickListener { settings() } })
        log = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        scroll = ScrollView(this).apply { addView(log) }
        mic = Button(this).apply { text = "🎤"; textSize = 30f; setOnClickListener { onMic() } }
        root.addView(top, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        root.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        root.addView(mic, LinearLayout.LayoutParams(MATCH_PARENT, dp(90)))
        setContentView(root)
    }

    private fun bubble(text: String, user: Boolean): TextView {
        val t = TextView(this).apply {
            this.text = text; textSize = 16f; setPadding(dp(12), dp(8), dp(12), dp(8))
            setBackgroundColor(if (user) 0x336AA8FF else 0x22888888)
        }
        val lp = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
            topMargin = dp(6); gravity = if (user) Gravity.END else Gravity.START
        }
        log.addView(t, lp); scroll.post { scroll.fullScroll(ScrollView.FOCUS_DOWN) }
        return t
    }
    private fun note(s: String) { bubble(s, false).alpha = 0.6f }

    private fun setState(s: S, label: String? = null) {
        state = s
        status.text = "🦙 " + (label ?: s.name.lowercase())
        mic.text = when (s) { S.IDLE -> "🎤"; S.LISTENING -> "⏹"; else -> "✋" }
    }

    private fun cfg(k: String, d: String) = prefs.getString(k, d) ?: d

    private fun settings() {
        fun field(hint: String, v: String) = EditText(this).apply { this.hint = hint; setText(v) }
        val url = field("Server URL (ending /v1)", cfg("url", "http://localhost:8080/v1"))
        val model = field("Model name (blank = default; required for Ollama)", cfg("model", ""))
        val key = field("API key (optional)", cfg("key", ""))
        val sys = field("System prompt", cfg("sys", defSys))
        val lang = field("Language (e.g. en-US)", cfg("lang", Locale.getDefault().toLanguageTag()))
        val hands = CheckBox(this).apply { text = "Hands-free (listen again after reply)"; isChecked = prefs.getBoolean("hands", true) }
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), 0) }
        listOf(url, model, key, sys, lang, hands).forEach { col.addView(it) }
        AlertDialog.Builder(this).setTitle("Settings").setView(ScrollView(this).apply { addView(col) })
            .setPositiveButton("Save") { _, _ ->
                prefs.edit().putString("url", url.text.toString().trim()).putString("model", model.text.toString().trim())
                    .putString("key", key.text.toString().trim()).putString("sys", sys.text.toString())
                    .putString("lang", lang.text.toString().trim()).putBoolean("hands", hands.isChecked).apply()
            }
            .setNeutralButton("Test") { _, _ -> test(url.text.toString().trim(), key.text.toString().trim()) }
            .setNegativeButton("Cancel", null).show()
    }

    private fun test(url: String, key: String) = Thread {
        val msg = try {
            val c = URL(url.trimEnd('/') + "/models").openConnection() as HttpURLConnection
            if (key.isNotEmpty()) c.setRequestProperty("Authorization", "Bearer $key")
            c.connectTimeout = 5000; c.readTimeout = 5000
            "✅ Connected (HTTP ${c.responseCode})"
        } catch (e: Exception) { "❌ ${e.message}" }
        runOnUiThread { note(msg) }
    }.start()

    // ---------- mic / speech input ----------
    private fun onMic() {
        when (state) {
            S.IDLE -> listen()
            S.LISTENING -> recognizer?.stopListening()
            else -> { cancelAll(); setState(S.IDLE) }   // barge-in / stop
        }
    }

    private fun listen() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1); return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) { note("Speech recognition unavailable"); return }
        tts?.stop(); pending.set(0)
        recognizer?.destroy()
        val r = SpeechRecognizer.createSpeechRecognizer(this); recognizer = r
        var bubble: TextView? = null
        r.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(p: Bundle?) = setState(S.LISTENING, "listening…")
            override fun onPartialResults(p: Bundle?) {
                val t = p?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
                if (bubble == null) bubble = bubble(t, true) else bubble!!.text = t
            }
            override fun onResults(res: Bundle?) {
                val t = res?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
                bubble?.let { log.removeView(it) }
                if (t.isNullOrBlank()) setState(S.IDLE) else ask(t)
            }
            override fun onError(e: Int) {
                bubble?.let { log.removeView(it) }
                setState(S.IDLE)
                if (e != SpeechRecognizer.ERROR_NO_MATCH && e != SpeechRecognizer.ERROR_SPEECH_TIMEOUT && e != SpeechRecognizer.ERROR_CLIENT)
                    note("Mic error $e")
            }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(v: Float) {}
            override fun onBufferReceived(b: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onEvent(t: Int, b: Bundle?) {}
        })
        r.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, cfg("lang", Locale.getDefault().toLanguageTag()))
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        })
    }

    // ---------- LLM (streaming) ----------
    private fun ask(text: String) {
        bubble(text, true)
        history.add("user" to text)
        val out = bubble("…", false)
        setState(S.THINKING, "thinking…")
        val gen = ++generation
        streamDone = false
        val msgs = JSONArray().put(JSONObject().put("role", "system").put("content", cfg("sys", defSys)))
        history.takeLast(20).forEach { msgs.put(JSONObject().put("role", it.first).put("content", it.second)) }
        val body = JSONObject().put("model", cfg("model", "").ifEmpty { "default" }).put("stream", true).put("messages", msgs)
        val url = cfg("url", "http://localhost:8080/v1").trimEnd('/') + "/chat/completions"
        val key = cfg("key", "")

        Thread {
            val full = StringBuilder(); var buf = StringBuilder()
            try {
                val c = URL(url).openConnection() as HttpURLConnection; conn = c
                c.requestMethod = "POST"; c.doOutput = true; c.connectTimeout = 10000; c.readTimeout = 120000
                c.setRequestProperty("Content-Type", "application/json")
                if (key.isNotEmpty()) c.setRequestProperty("Authorization", "Bearer $key")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
                if (c.responseCode !in 200..299) throw RuntimeException("HTTP ${c.responseCode}: " + (c.errorStream?.bufferedReader()?.readText()?.take(200) ?: ""))
                c.inputStream.bufferedReader().useLines { lines ->
                    for (l in lines) {
                        if (gen != generation) break
                        if (!l.startsWith("data:")) continue
                        val p = l.substring(5).trim(); if (p == "[DONE]") break
                        val d = try { JSONObject(p).getJSONArray("choices").getJSONObject(0).getJSONObject("delta").optString("content", "") } catch (e: Exception) { "" }
                        if (d.isEmpty()) continue
                        full.append(d); buf.append(d)
                        runOnUiThread { if (gen == generation) { out.text = full.toString(); scroll.fullScroll(ScrollView.FOCUS_DOWN); if (state != S.SPEAKING) setState(S.SPEAKING, "speaking…") } }
                        val re = Regex("^([\\s\\S]*?[.!?\\n])(\\s|$)")
                        while (true) {
                            val m = re.find(buf) ?: break
                            speak(m.groupValues[1]); buf = StringBuilder(buf.substring(m.value.length))
                        }
                    }
                }
                if (gen == generation && buf.isNotBlank()) speak(buf.toString())
            } catch (e: Exception) {
                if (gen == generation) runOnUiThread {
                    out.text = "⚠ ${e.message}\n\nCheck Settings → server URL and that the Llama server is running."
                    if (history.isNotEmpty() && history.last().first == "user") history.removeAt(history.size - 1)
                    streamDone = true; setState(S.IDLE, "error")
                }
                return@Thread
            }
            if (gen != generation) return@Thread
            runOnUiThread {
                if (full.isNotEmpty()) history.add("assistant" to full.toString())
                streamDone = true
                if (pending.get() <= 0) finishTurn(full.isNotEmpty())
            }
        }.start()
    }

    // ---------- speech output ----------
    private fun speak(s: String) {
        val t = s.replace(Regex("[*_`#>~]+"), "").replace(Regex("\\s+"), " ").trim()
        if (t.isEmpty() || !ttsReady) return
        pending.incrementAndGet()
        tts?.language = Locale.forLanguageTag(cfg("lang", Locale.getDefault().toLanguageTag()))
        tts?.speak(t, TextToSpeech.QUEUE_ADD, null, "u${System.nanoTime()}")
    }

    private fun utteranceEnded() = runOnUiThread {
        if (pending.decrementAndGet() <= 0 && streamDone && state == S.SPEAKING) finishTurn(true)
    }

    private fun finishTurn(spoke: Boolean) {
        pending.set(0); setState(S.IDLE)
        if (spoke && prefs.getBoolean("hands", true)) listen()
    }

    private fun cancelAll() {
        generation++; streamDone = true; pending.set(0)
        try { conn?.disconnect() } catch (_: Exception) {}
        recognizer?.cancel(); tts?.stop()
    }

    override fun onDestroy() {
        cancelAll(); recognizer?.destroy(); tts?.shutdown(); super.onDestroy()
    }
}
