// Fake STT / LLM / TTS on one port so the app can be tried with no models.
// Point all three URLs in Settings at http://localhost:8099/... (these are the defaults below if you pass --defaults).
const http = require('http');

function tone(ms = 400, hz = 440, rate = 16000) {
  const n = (rate * ms) / 1000, pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000 * Math.min(1, (n - i) / 800)), i * 2);
  return pcm;
}
const wav = (pcm, rate = 16000) => {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
};

function createServer() {
  return http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      if (req.url === '/v1/audio/transcriptions') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ text: 'Hello, can you hear me?' }));
      }
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const words = 'Yes, I can hear you loud and clear. This is the mock model speaking. How can I help today?'.split(' ');
        let i = 0;
        const t = setInterval(() => {
          if (i >= words.length) { res.write('data: [DONE]\n\n'); clearInterval(t); return res.end(); }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: words[i++] + ' ' } }] })}\n\n`);
        }, 40);
        res.on('close', () => clearInterval(t));
        return;
      }
      if (req.url === '/v1/audio/speech') {
        res.setHeader('Content-Type', 'audio/wav');
        return res.end(wav(tone(500, 300 + Math.random() * 300)));
      }
      res.statusCode = 404; res.end();
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8099);
  createServer().listen(port, () => console.log(`mock backend on http://localhost:${port}`));
}
module.exports = { createServer, wav, tone };
