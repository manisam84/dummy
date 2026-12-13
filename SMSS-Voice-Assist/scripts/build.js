// Builds with a running build number as the patch version: <major>.<minor>.<build>.
// Build number = GitHub Actions run number in CI, otherwise the git commit count.
const { execSync, spawnSync } = require('child_process');
const base = require('../package.json').version.split('.');
let n = process.env.GITHUB_RUN_NUMBER;
if (!n) { try { n = execSync('git rev-list --count HEAD', { encoding: 'utf8' }).trim(); } catch { n = '0'; } }
const version = `${base[0]}.${base[1]}.${n}`;
console.log(`Building SMSS-Voice-Assist ${version}`);
const bin = require('path').join(__dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
const r = spawnSync(bin, ['--win', ...process.argv.slice(2), `-c.extraMetadata.version=${version}`], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
