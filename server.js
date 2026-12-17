const express = require('express');
const { Pool } = require('pg');
const Busboy = require('busboy');
const crypto = require('crypto');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const CHUNK = 4 * 1024 * 1024;
const MAX_FILE = 600 * 1024 * 1024;
const local = !process.env.DATABASE_URL || /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: local ? false : { rejectUnauthorized: false },
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

/* ---------- auth (signed cookie, no extra deps) ---------- */
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const getCookie = (req, name) => {
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
};
const isAdmin = (req) => {
  const [exp, sig] = getCookie(req, 'sid').split('.');
  return !!exp && Number(exp) > Date.now() && safeEq(sig || '', sign(exp));
};
const needAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: 'unauthorized' }));

const attempts = new Map();
const tooMany = (ip) => {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  attempts.set(ip, list);
  return list.length >= 8;
};

app.post('/api/login', express.json(), (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(500).json({ error: 'ADMIN_PASSWORD is not set' });
  if (tooMany(req.ip)) return res.status(429).json({ error: 'too many attempts' });
  if (!safeEq(req.body?.password || '', ADMIN_PASSWORD)) {
    attempts.get(req.ip).push(Date.now());
    return res.status(401).json({ error: 'wrong password' });
  }
  const exp = String(Date.now() + 12 * 3600 * 1000);
  res.setHeader('Set-Cookie', `sid=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.NODE_ENV === 'production' || process.env.RENDER ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/me', needAdmin, (req, res) => res.json({ ok: true }));

/* ---------- database ---------- */
async function init() {
  await pool.query(`
    create table if not exists releases(
      id serial primary key,
      version text not null,
      notes text not null default '',
      filename text not null,
      size bigint not null default 0,
      sha256 text,
      downloads int not null default 0,
      ready boolean not null default false,
      created_at timestamptz not null default now());
    create table if not exists chunks(
      release_id int references releases(id) on delete cascade,
      idx int not null,
      data bytea not null,
      primary key(release_id, idx));`);
}

const cols = 'id,version,notes,filename,size,sha256,downloads,created_at';

/* ---------- public API ---------- */
app.get('/api/releases', async (req, res) => {
  try {
    const { rows } = await pool.query(`select ${cols} from releases where ready order by created_at desc, id desc`);
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db' }); }
});

async function sendFile(req, res, row) {
  if (!row) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', row.size);
  res.setHeader('Content-Disposition', `attachment; filename="${row.filename}"`);
  let closed = false;
  req.on('close', () => { closed = true; });
  pool.query('update releases set downloads = downloads + 1 where id = $1', [row.id]).catch(() => {});
  try {
    for (let i = 0; !closed; i++) {
      const { rows } = await pool.query('select data from chunks where release_id=$1 and idx=$2', [row.id, i]);
      if (!rows.length) break;
      if (!res.write(rows[0].data)) await new Promise((r) => res.once('drain', r));
    }
    res.end();
  } catch (e) { console.error(e); res.destroy(); }
}
app.get('/download/latest', async (req, res) => {
  const { rows } = await pool.query('select id,filename,size from releases where ready order by created_at desc, id desc limit 1');
  sendFile(req, res, rows[0]);
});
app.get('/download/:id(\\d+)', async (req, res) => {
  const { rows } = await pool.query('select id,filename,size from releases where ready and id=$1', [req.params.id]);
  sendFile(req, res, rows[0]);
});

/* ---------- admin API ---------- */
app.post('/api/admin/upload', needAdmin, (req, res) => {
  let bb;
  try { bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_FILE, files: 1 } }); }
  catch { return res.status(400).json({ error: 'bad request' }); }
  const fields = {};
  let job = null, createdId = null;
  bb.on('field', (k, v) => { fields[k] = String(v).slice(0, 4000); });
  bb.on('file', (name, file, info) => {
    const filename = path.basename(info.filename || 'file').replace(/[^\w.\- ]/g, '_');
    if (!/\.(exe|msi|zip)$/i.test(filename) || !fields.version) { file.resume(); return; }
    job = (async () => {
      const ins = await pool.query('insert into releases(version,notes,filename) values($1,$2,$3) returning id', [fields.version.trim(), (fields.notes || '').trim(), filename]);
      const id = (createdId = ins.rows[0].id);
      let parts = [], len = 0, idx = 0, total = 0;
      const hash = crypto.createHash('sha256');
      const flush = async () => {
        if (!len) return;
        await pool.query('insert into chunks(release_id,idx,data) values($1,$2,$3)', [id, idx++, Buffer.concat(parts, len)]);
        parts = []; len = 0;
      };
      for await (const c of file) { hash.update(c); total += c.length; parts.push(c); len += c.length; if (len >= CHUNK) await flush(); }
      if (file.truncated) throw new Error('file too large');
      await flush();
      await pool.query('update releases set size=$2, sha256=$3, ready=true where id=$1', [id, total, hash.digest('hex')]);
      return id;
    })();
    job.catch(() => {});
  });
  bb.on('close', async () => {
    if (!job) return res.status(400).json({ error: 'need version + .exe/.msi/.zip file' });
    try { res.json({ ok: true, id: await job }); }
    catch (e) {
      console.error(e);
      if (createdId) pool.query('delete from releases where id=$1', [createdId]).catch(() => {});
      res.status(500).json({ error: e.message });
    }
  });
  req.pipe(bb);
});
app.delete('/api/admin/releases/:id', needAdmin, async (req, res) => {
  await pool.query('delete from releases where id=$1', [req.params.id]);
  res.json({ ok: true });
});

/* ---------- static ---------- */
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

init().then(() => app.listen(PORT, () => console.log('SPEEDING site on :' + PORT)))
  .catch((e) => { console.error('DB init failed', e); process.exit(1); });
