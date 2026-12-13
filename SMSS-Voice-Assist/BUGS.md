# Reported bugs

Tracked in the Linear project [SMSS Voice Assist](https://linear.app/smss/project/smss-voice-assist-39071af498c1), linked to PR #3
("Add SMSS-Voice-Assist desktop voice app for local models"). Each bug has a regression test in `test/bugs.test.js` (run `npm test`). The test IDs below match the output
(`PASS BUG-002 ...`). When you report a new bug, add a section here and a `bug('BUG-00N', ...)` test.

| ID | Linear | Bug | Status | Test |
|---|---|---|---|---|
| BUG-001 | [SMS-5](https://linear.app/smss/issue/SMS-5) | "fetch failed" with no detail when a server is unreachable | Fixed | `BUG-001` |
| BUG-002 | [SMS-9](https://linear.app/smss/issue/SMS-9) | Text input called speech-to-text / text-to-speech | Fixed | `BUG-002` |
| BUG-003 | [SMS-6](https://linear.app/smss/issue/SMS-6) | Thinking = Off was never sent to the model | Fixed | `BUG-003` |
| BUG-004 | [SMS-7](https://linear.app/smss/issue/SMS-7) | LLM request took 24 s | Mitigated, cause unconfirmed | `BUG-004` |
| BUG-005 | [SMS-8](https://linear.app/smss/issue/SMS-8) | Session "…" menu visible with no session | Fixed | `BUG-005` |
| BUG-006 | [SMS-10](https://linear.app/smss/issue/SMS-10) | Conversation history sent to the model with no limit | Fixed | `BUG-006` |

## BUG-001: "fetch failed" with no detail
- **Reported:** the screen showed only `fetch failed`.
- **Cause:** the error did not say which service (speech-to-text, LLM or text-to-speech) or URL failed, and the underlying
  network code (e.g. `ECONNREFUSED`) was lost. Node nests that code inside an `AggregateError` when a host such as
  `localhost` resolves to several addresses.
- **Fix:** every request goes through `call()` in `src/pipeline.js`, which reports
  `Cannot reach <service> at <url> (<code>). Is the server running? Check Settings.` The log file records the cause.
- **Test:** unreachable server gives a message naming the service, URL and `ECONNREFUSED` (also via `localhost`), the same
  message surfaces from a full turn, and it is written to the log file.

## BUG-002: Text input called speech-to-text and text-to-speech
- **Reported:** a typed message should go straight to the model and the reply should be shown as text.
- **Cause:** the typed path still synthesized the reply with text-to-speech and played it.
- **Fix:** `src/turn.js` has a text-only branch: typed (or dictated-then-edited) text calls only the LLM and streams the
  reply to the screen. Voice turns (Live, send-while-recording) still use all three services.
- **Test:** a typed turn makes exactly one request (the LLM), sends no audio to the UI, stores the text reply in the session,
  and saves no reply audio. A dictated turn also skips speech-to-text but keeps the original recording. A voice turn is the
  control and does call all three services.

## BUG-003: Thinking = Off was never sent
- **Reported:** Thinking set to Off did not seem to reach the model.
- **Cause:** Off meant "leave the field out", so reasoning models kept thinking by their own default (slow).
- **Fix:** `thinkingParams()` in `src/pipeline.js` sends `reasoning_effort: "none"` for Off (or
  `chat_template_kwargs.enable_thinking`, or nothing, per Settings → LLM → "Send thinking level as"). The warm-up request
  uses it too.
- **Test:** the request body carries `reasoning_effort: "none"` for Off, `low` / `high` for those levels, the footer
  selector overrides the saved setting, the other two parameter styles work, and the warm-up request also sends it.
- **Note:** the app now sends the setting; the server must honour it. Check the request in the Debugging dashboard.

## BUG-004: LLM request took 24 s
- **Reported:** a text request to the LLM took 24 s.
- **Likely causes (not confirmed without the user's timeline):** the local server unloading an idle model (cold load), and
  a reasoning model thinking because Thinking was not actually Off (see BUG-003).
- **Mitigations:** the model is warmed with a 1-token request at app start, when the mic opens, while typing, and after
  saving settings; Thinking now defaults to Off; each request records a timeline (`response headers`,
  `first reasoning token`, `first answer token`) in the Debugging dashboard and log.
- **Test:** Thinking defaults to Off; the warm-up request is tiny and non-streaming; the timeline separates
  reasoning time from answer time.
- **Open:** if replies are still slow, attach the dashboard timeline of one request.

## BUG-005: Session "…" menu visible with no session
- **Found while testing the new UI** (not reported by the user).
- **Cause:** `.icon { display: grid }` overrode the `hidden` attribute.
- **Fix:** `[hidden] { display: none !important }` in `renderer/style.css`.
- **Test:** the stylesheet has the rule and the button starts `hidden`.

## BUG-006: Conversation history sent with no limit
- **Reported:** the context carried with each request had no limit.
- **Cause:** every request included the whole session. Requests slow down as a session grows, and once the model's context
  window overflows (Ollama defaults to about 4K tokens) the oldest text, even the system prompt, can be cut off silently.
- **Fix:** `historyMessages()` in `src/turn.js` sends the system prompt plus the most recent turns, within a turn limit
  (default 10) and a character budget (default 8000, about 2000 tokens). Oldest turns go first, the new message is always
  kept, and unanswered (interrupted) turns are skipped. Settings → LLM → Conversation memory changes both (0 turns = none).
  The log shows `context = system prompt + K of N past turns`. Also fixed: `config.load()` shared nested objects with the
  defaults.
- **Test:** turn limit, character budget, zero memory, the real request body after 25 past turns, and no shared defaults.
- **Tuning:** if your model has a large context window you can raise both limits. Attached text files are added to the
  current message on top of this budget (up to 20,000 characters each).
