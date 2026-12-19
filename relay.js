// Phone <-> PC relay for SPEEDING.
// The Windows app registers a (id, key) pair and shows it as a QR code. The Android app scans it and from then on
// both sides talk through this server:  phone -> commands (add / pause / resume / remove) -> PC,  PC -> job state -> phone.
// Everything is kept in memory (nothing is written to the database). If the server restarts, both apps simply "hello" again.
const crypto = require('crypto');
const express = require('express');

const MAX_PAIRS = 3000, MAX_QUEUE = 300, MAX_JOBS = 120;
const QUEUE_TTL = 24 * 3600e3, PAIR_TTL = 14 * 24 * 3600e3, ONLINE = 45e3, HOLD = 25e3;
const pairs = new Map();                                     // id -> { hash, name, pcSeen, phoneSeen, touched, queue, jobs, waiters }

const ID = /^[a-z0-9]{10,32}$/, KEY = /^[a-f0-9]{32,128}$/;
const MODE = /^(auto|audio|q\d{3,4})(\.(mp4|mkv|webm|mov|avi|mp3|m4a|opus|wav|flac|aac))?$/;
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n\u0000]/g, ' ').slice(0, n) : '');
const num = (v) => (Number.isFinite(+v) ? +v : 0);

const bad = new Map();                                       // ip -> timestamps of failed key checks
const blocked = (ip) => { const n = Date.now(), l = (bad.get(ip) || []).filter((t) => n - t < 15 * 60e3); bad.set(ip, l); return l.length >= 40; };
const fail = (ip) => { const l = bad.get(ip) || []; l.push(Date.now()); bad.set(ip, l); };

function auth(req, res, next) {
  const id = req.params.id, key = String(req.headers['x-key'] || '');
  if (!ID.test(id) || !KEY.test(key)) return res.status(400).json({ ok: false, error: 'bad id or key' });
  if (blocked(req.ip)) return res.status(429).json({ ok: false, error: 'too many attempts' });
  const p = pairs.get(id);
  if (!p) return res.status(404).json({ ok: false, error: 'unknown pair' });
  if (!same(p.hash, sha(key))) { fail(req.ip); return res.status(401).json({ ok: false, error: 'wrong key' }); }
  p.touched = Date.now(); req.pair = p; next();
}
const ago = (t) => (t ? Date.now() - t : -1);                  // milliseconds since that moment (the PC and the server clocks need not agree)
const wake = (p) => { const w = [...p.waiters]; p.waiters.clear(); w.forEach((f) => f()); };
const fresh = (p) => { const n = Date.now(); p.queue = p.queue.filter((c) => n - c.t < QUEUE_TTL); };

module.exports = function mount(app) {
  const J = express.json({ limit: '300kb' });

  // either side: make sure the pair exists (first call creates it with this key, later calls must use the same key)
  app.post('/api/relay/:id/hello', J, (req, res) => {
    const id = req.params.id, key = String(req.headers['x-key'] || '');
    if (!ID.test(id) || !KEY.test(key)) return res.status(400).json({ ok: false, error: 'bad id or key' });
    if (blocked(req.ip)) return res.status(429).json({ ok: false, error: 'too many attempts' });
    let p = pairs.get(id);
    if (!p) {
      if (pairs.size >= MAX_PAIRS) return res.status(503).json({ ok: false, error: 'server full' });
      p = { hash: sha(key), name: '', pcSeen: 0, phoneSeen: 0, touched: Date.now(), queue: [], jobs: [], waiters: new Set() };
      pairs.set(id, p);
    } else if (!same(p.hash, sha(key))) { fail(req.ip); return res.status(401).json({ ok: false, error: 'wrong key' }); }
    p.touched = Date.now();
    if (req.body && req.body.role === 'pc') { p.pcSeen = Date.now(); if (req.body.name) p.name = str(req.body.name, 60); }
    else if (req.body && req.body.role === 'phone') p.phoneSeen = Date.now();
    res.json({ ok: true, pcName: p.name, pcOnline: Date.now() - p.pcSeen < ONLINE, phoneAgo: ago(p.phoneSeen) });
  });

  // PC: long-poll for commands from the phone (also its heartbeat)
  app.get('/api/relay/:id/pull', auth, async (req, res) => {
    const p = req.pair; p.pcSeen = Date.now(); fresh(p);
    if (!p.queue.length) {
      let wait = Math.min(HOLD, Math.max(0, num(req.query.wait) * 1000));
      if (wait) await new Promise((ok) => {
        const done = () => { clearTimeout(tm); p.waiters.delete(done); res.off('close', done); ok(); };
        const tm = setTimeout(done, wait); p.waiters.add(done); res.on('close', done);
      });
    }
    if (res.writableEnded || res.destroyed) return;
    p.pcSeen = Date.now();
    const cmds = p.queue.splice(0, 50);
    res.json({ ok: true, cmds, phoneAgo: ago(p.phoneSeen) });
  });

  // PC: publish the state of the jobs that came from the phone
  app.post('/api/relay/:id/state', auth, J, (req, res) => {
    const p = req.pair; p.pcSeen = Date.now();
    const list = Array.isArray(req.body && req.body.jobs) ? req.body.jobs.slice(0, MAX_JOBS) : [];
    p.jobs = list.map((j) => ({
      rid: str(j.rid, 40), name: str(j.name, 200), state: ['run', 'done', 'fail', 'paused'].includes(j.state) ? j.state : 'run',
      pct: Math.max(0, Math.min(100, num(j.pct))), got: num(j.got), size: num(j.size), speed: num(j.speed), msg: str(j.msg, 200),
      xs: str(j.xs, 8), xp: Math.max(0, Math.min(100, num(j.xp))),
    })).filter((j) => j.rid);
    res.json({ ok: true });
  });

  // PC: forget this pair (the QR code is renewed)
  app.delete('/api/relay/:id', auth, (req, res) => { wake(req.pair); pairs.delete(req.params.id); res.json({ ok: true }); });

  // phone: send a command to the PC
  app.post('/api/relay/:id/cmd', auth, J, (req, res) => {
    const p = req.pair, b = req.body || {}; p.phoneSeen = Date.now(); fresh(p);
    if (p.queue.length >= MAX_QUEUE) return res.status(429).json({ ok: false, error: 'too many waiting commands' });
    const type = str(b.type, 10);
    if (type === 'add') {
      const url = str(b.url, 4000).trim();
      if (!/^(https?:\/\/|magnet:\?)/i.test(url)) return res.status(400).json({ ok: false, error: 'bad link' });
      const rid = crypto.randomBytes(5).toString('hex');
      p.queue.push({ t: Date.now(), type, rid, url, mode: MODE.test(b.mode || '') ? b.mode : 'auto', title: str(b.title, 200), from: str(b.from, 40) });
      wake(p); return res.json({ ok: true, rid, pcOnline: Date.now() - p.pcSeen < ONLINE });
    }
    if (['pause', 'resume', 'remove'].includes(type) && /^[a-f0-9]{10}$/.test(b.rid || '')) {
      p.queue.push({ t: Date.now(), type, rid: b.rid }); wake(p); return res.json({ ok: true });
    }
    res.status(400).json({ ok: false, error: 'bad command' });
  });

  // phone: is the PC there, and how are the jobs going
  app.get('/api/relay/:id/state', auth, (req, res) => {
    const p = req.pair; p.phoneSeen = Date.now();
    res.json({ ok: true, pcOnline: Date.now() - p.pcSeen < ONLINE, pcName: p.name, waiting: p.queue.length, jobs: p.jobs });
  });

  setInterval(() => { const n = Date.now(); for (const [id, p] of pairs) if (n - p.touched > PAIR_TTL) pairs.delete(id); }, 3600e3).unref();
};
module.exports._pairs = pairs;
