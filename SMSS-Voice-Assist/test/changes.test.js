// One test per change request. IDs match CHANGES.md. Static checks of the UI structure (no Electron needed).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const names = (dialogId) => {
  const m = html.match(new RegExp(`<dialog id="${dialogId}">([\\s\\S]*?)</dialog>`));
  assert.ok(m, `missing dialog ${dialogId}`);
  return [...m[1].matchAll(/name="([\w.]+)"/g)].map((x) => x[1]);
};

const tests = [];
const change = (id, title, fn) => tests.push({ id, title, fn });

change('CHG-001', 'Settings opens a menu: Model settings, Configuration, Debugging', () => {
  const menu = html.match(/<div id="settingsMenu"[\s\S]*?<\/div>/)[0];
  assert.deepStrictEqual([...menu.matchAll(/id="(mi\w+)"/g)].map((m) => m[1]), ['miModel', 'miConfig', 'miDebug']);
  assert.match(menu, /Model settings[\s\S]*Configuration[\s\S]*Debugging/);
  assert.match(html, /id="settingsBtn"/);
  assert.ok(!/id="debugBtn"/.test(html), 'the standalone sidebar Debugging item was replaced by the menu entry');

  // (1) Model settings = the three endpoints (+ Test all)
  const model = names('dlgModel');
  for (const f of ['stt.url', 'stt.model', 'llm.url', 'llm.model', 'llm.apiKey', 'tts.url', 'tts.model', 'tts.voice', 'tts.format']) assert.ok(model.includes(f), f);
  assert.match(html, /id="testAll"/);
  assert.strictEqual((html.match(/class="test">Test connection/g) || []).length, 3);   // one per endpoint

  // (2) Configuration = context, thinking parameter, system prompt, voice detection
  const config = names('dlgConfig');
  for (const f of ['llm.memoryTurns', 'llm.memoryChars', 'llm.thinkingParam', 'llm.system', 'vad.threshold', 'vad.silenceMs']) assert.ok(config.includes(f), f);

  // (3) Debugging = log level, request dashboard, open log file
  assert.deepStrictEqual(names('dlgDebug'), ['debug.level']);
  const dbg = html.match(/<dialog id="dlgDebug">[\s\S]*?<\/dialog>/)[0];
  assert.match(dbg, /id="openDash"/); assert.match(dbg, /id="logBtn"/);
  for (const level of ['error', 'warn', 'info', 'debug']) assert.match(dbg, new RegExp(`<option value="${level}"`));

  // every setting lives in exactly one panel
  const all = [...names('dlgModel'), ...config, ...names('dlgDebug')];
  assert.strictEqual(new Set(all).size, all.length, 'a setting appears in two panels');
});

for (const t of tests) {
  try { t.fn(); console.log(`PASS ${t.id}  ${t.title}`); } catch (e) { console.log(`FAIL ${t.id}  ${t.title}\n     ${e.message}`); process.exitCode = 1; }
}
