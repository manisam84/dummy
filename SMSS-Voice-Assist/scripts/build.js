// Builds with an ever-increasing build number as the patch version: <major>.<minor>.<build>.
// The counter lives in build-number.txt (commit it). Every local build bumps it by one, so each
// build you make gets a new version, even without a new commit. In CI the committed value is used as-is.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const counterFile = path.join(root, 'build-number.txt');
const base = require('../package.json').version.split('.');

let n = parseInt(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, 'utf8') : '0', 10) || 0;
if (!process.env.CI) { n += 1; fs.writeFileSync(counterFile, n + '\n'); }
const version = `${base[0]}.${base[1]}.${n}`;
console.log(`Building SMSS-Voice-Assist ${version}`);

const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
const r = spawnSync(bin, ['--win', ...process.argv.slice(2), `-c.extraMetadata.version=${version}`], { stdio: 'inherit', shell: process.platform === 'win32', cwd: root });
if (r.status !== 0 && !process.env.CI) { fs.writeFileSync(counterFile, (n - 1) + '\n'); }   // failed build doesn't burn a number
process.exit(r.status ?? 1);
