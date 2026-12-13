# Change requests

Tracked in the Linear project [SMSS Voice Assist](https://linear.app/smss/project/smss-voice-assist-39071af498c1), linked to PR #3
("Add SMSS-Voice-Assist desktop voice app for local models"). Each change has a test in `test/changes.test.js`.
Bugs are listed separately in [BUGS.md](BUGS.md).

| ID | Linear | Change | Test |
|---|---|---|---|
| CHG-001 | [SMS-11](https://linear.app/smss/issue/SMS-11) | Settings opens a menu: Model settings, Configuration, Debugging | `CHG-001` |

## CHG-001: Settings menu
Clicking **SMSS** (the Settings row at the bottom of the sidebar) opens a menu with three entries, each opening its own panel:

1. **Model settings** (endpoints): speech-to-text, LLM and text-to-speech, each with a preset menu, **Test connection**,
   and a **Test all** button. The LLM section also has **Detect**.
2. **Configuration**: conversation context (past turns sent, max characters of history), how the thinking level is sent,
   the system prompt, and voice detection (Live).
3. **Debugging**: the log level (Error / Warn / Info / Debug), **Open request dashboard**, and **Open log file**.

The separate "Debugging" item in the sidebar was removed, since it is now in this menu. The "+" menu entry
"Model settings" opens the first panel.
