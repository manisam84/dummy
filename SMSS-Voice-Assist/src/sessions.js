// A session = one continuous listening period. Each turn stores the user's
// recorded audio and every audio chunk the assistant spoke back, plus text.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class SessionStore {
  constructor(root) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }
  dir(id) { return path.join(this.root, id); }

  create() {
    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(2).toString('hex');
    const session = { id, startedAt: Date.now(), endedAt: null, title: 'New session', turns: [] };
    fs.mkdirSync(this.dir(id), { recursive: true });
    this.write(session);
    return session;
  }

  write(s) { fs.writeFileSync(path.join(this.dir(s.id), 'session.json'), JSON.stringify(s, null, 2)); }

  get(id) {
    return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'session.json'), 'utf8'));
  }

  list() {
    return fs.readdirSync(this.root)
      .map((id) => { try { return this.get(id); } catch { return null; } })
      .filter((s) => s && s.turns.length > 0)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(({ id, startedAt, endedAt, title, turns }) => ({ id, startedAt, endedAt, title, turns: turns.length }));
  }

  addFile(session, name, data) {
    fs.writeFileSync(path.join(this.dir(session.id), name), data);
    return name;
  }

  addTurn(session, turn) {
    session.turns.push(turn);
    if (session.turns.length === 1 && turn.user.text) session.title = turn.user.text.slice(0, 60);
    this.write(session);
  }

  end(session) { session.endedAt = Date.now(); this.write(session); }

  readAudio(id, name) {
    if (name !== path.basename(name)) throw new Error('bad file name');
    return fs.readFileSync(path.join(this.dir(path.basename(id)), name));
  }

  remove(id) { fs.rmSync(this.dir(path.basename(id)), { recursive: true, force: true }); }
}

module.exports = { SessionStore };
