// Plain-text log at <userData>/logs/app.log (rotated at 1 MB). Never logs audio or API keys.
const fs = require('fs');
const path = require('path');

let file = null;
function init(dir) {
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'app.log');
  try { if (fs.statSync(file).size > 1e6) fs.renameSync(file, file + '.1'); } catch { /* no log yet */ }
  return file;
}

const redact = (s) => String(s).replace(/(Bearer\s+)[\w.\-]+/gi, '$1***');

function describe(e) {
  if (!(e instanceof Error)) return String(e);
  const c = e.cause;
  return redact(`${e.name}: ${e.message}` + (c ? ` | cause: ${c.code || ''} ${c.message || c}` : '') + (e.stack ? `\n${e.stack.split('\n').slice(1, 4).join('\n')}` : ''));
}

function write(level, msg, extra) {
  const line = `${new Date().toISOString()} ${level.padEnd(5)} ${redact(msg)}${extra === undefined ? '' : ' ' + (extra instanceof Error ? describe(extra) : redact(JSON.stringify(extra)))}\n`;
  if (file) { try { fs.appendFileSync(file, line); } catch { /* ignore */ } }
  (level === 'ERROR' ? console.error : console.log)(line.trimEnd());
}

module.exports = {
  init, describe, path: () => file,
  info: (m, x) => write('INFO', m, x), warn: (m, x) => write('WARN', m, x), error: (m, x) => write('ERROR', m, x),
};
