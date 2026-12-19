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
      kind text not null default 'app',
      downloads int not null default 0,
      ready boolean not null default false,
      created_at timestamptz not null default now());
    create table if not exists chunks(
      release_id int references releases(id) on delete cascade,
      idx int not null,
      data bytea not null,
      primary key(release_id, idx));
    create table if not exists media(
      id serial primary key,
      kind text not null,
      filename text not null,
      mime text not null,
      size bigint not null default 0,
      ready boolean not null default false,
      created_at timestamptz not null default now());
    create table if not exists media_chunks(
      media_id int references media(id) on delete cascade,
      idx int not null,
      data bytea not null,
      primary key(media_id, idx));
    alter table releases add column if not exists kind text not null default 'app';
    alter table releases add column if not exists published boolean not null default true;
    alter table media add column if not exists caption text not null default '';
    alter table media add column if not exists sort int not null default 0;
    create table if not exists settings(key text primary key, value jsonb not null default '{}');
    create table if not exists downloads_log(
      id bigserial primary key,
      release_id int,
      version text,
      at timestamptz not null default now());
    create index if not exists downloads_log_at on downloads_log(at);`);
}

const cols = 'id,version,notes,filename,size,sha256,downloads,created_at,kind';

/* ---------- public API ---------- */
app.get('/api/releases', async (req, res) => {
  try {
    const { rows } = await pool.query(`select ${cols} from releases where ready and published order by created_at desc, id desc`);
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db' }); }
});

/* ---------- site settings ---------- */
const D = {
  announce: { on: false, ar: '', en: '', link: '' },
  hero: { h1_ar: '', h1_en: '', lead_ar: '', lead_en: '' },
  links: { discord: '', telegram: '', youtube: '', facebook: '', instagram: '', email: '' },
  req: { ar: '', en: '' },
  update: { title_ar: '', title_en: '', body_ar: '', body_en: '' },
  site: { footer: '', downloads_off: false, off_msg_ar: '', off_msg_en: '', show_count: true, show_sha: true, show_all: true },
};
const str = (v, n = 500) => String(v ?? '').slice(0, n);
const bool = (v) => v === true || v === 'true';
const url = (v) => (/^https?:\/\//i.test(String(v || '').trim()) ? str(v, 300).trim() : '');
function cleanSettings(x = {}) {
  const a = x.announce || {}, h = x.hero || {}, l = x.links || {}, r = x.req || {}, t = x.site || {}, u = x.update || {};
  return {
    announce: { on: bool(a.on), ar: str(a.ar, 300), en: str(a.en, 300), link: url(a.link) },
    hero: { h1_ar: str(h.h1_ar, 120), h1_en: str(h.h1_en, 120), lead_ar: str(h.lead_ar, 300), lead_en: str(h.lead_en, 300) },
    links: {
      discord: url(l.discord), telegram: url(l.telegram), youtube: url(l.youtube),
      facebook: url(l.facebook), instagram: url(l.instagram),
      email: /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(String(l.email || '').trim()) ? str(l.email, 120).trim() : '',
    },
    req: { ar: str(r.ar, 1500), en: str(r.en, 1500) },
    update: { title_ar: str(u.title_ar, 120), title_en: str(u.title_en, 120), body_ar: str(u.body_ar, 4000), body_en: str(u.body_en, 4000) },
    faq: (Array.isArray(x.faq) ? x.faq : []).slice(0, 20)
      .map((f) => ({ qa: str(f?.qa, 200), aa: str(f?.aa, 1500), qe: str(f?.qe, 200), ae: str(f?.ae, 1500) }))
      .filter((f) => f.qa || f.qe || f.aa || f.ae),
    site: {
      footer: str(t.footer, 200), downloads_off: bool(t.downloads_off),
      off_msg_ar: str(t.off_msg_ar, 300), off_msg_en: str(t.off_msg_en, 300),
      show_count: t.show_count === undefined ? true : bool(t.show_count),
      show_sha: t.show_sha === undefined ? true : bool(t.show_sha),
      show_all: t.show_all === undefined ? true : bool(t.show_all),
    },
  };
}
async function getSettings() {
  try {
    const { rows } = await pool.query("select value from settings where key='main'");
    const v = rows[0]?.value || {};
    const m = (k) => ({ ...D[k], ...(v[k] || {}) });
    return { announce: m('announce'), hero: m('hero'), links: m('links'), req: m('req'), update: m('update'), faq: Array.isArray(v.faq) ? v.faq : [], site: m('site') };
  } catch (e) { console.error(e); return { ...D, faq: [] }; }
}
app.get('/api/settings', async (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.json(await getSettings()); });

async function sendFile(req, res, row) {
  if (!row) return res.status(404).send('Not found');
  const st = await getSettings();
  if (st.site.downloads_off) return res.status(503).type('text/plain; charset=utf-8').send(st.site.off_msg_ar || st.site.off_msg_en || 'Downloads are temporarily unavailable.');
  res.setHeader('Content-Type', /\.apk$/i.test(row.filename) ? 'application/vnd.android.package-archive' : 'application/octet-stream');
  res.setHeader('Content-Length', row.size);
  res.setHeader('Content-Disposition', `attachment; filename="${row.filename}"`);
  let closed = false;
  req.on('close', () => { closed = true; });
  pool.query('update releases set downloads = downloads + 1 where id = $1', [row.id]).catch(() => {});
  pool.query('insert into downloads_log(release_id,version) values($1,$2)', [row.id, row.version]).catch(() => {});
  try {
    for (let i = 0; !closed; i++) {
      const { rows } = await pool.query('select data from chunks where release_id=$1 and idx=$2', [row.id, i]);
      if (!rows.length) break;
      if (!res.write(rows[0].data)) await new Promise((r) => res.once('drain', r));
    }
    res.end();
  } catch (e) { console.error(e); res.destroy(); }
}
const latest = (kind) => async (req, res) => {
  const { rows } = await pool.query("select id,version,filename,size from releases where ready and published and kind=$1 order by created_at desc, id desc limit 1", [kind]);
  sendFile(req, res, rows[0]);
};
app.get('/download/latest', latest('app'));
app.get('/download/latest-extension', latest('extension'));
app.get('/download/latest-android', latest('android'));
app.get('/download/:id(\\d+)', async (req, res) => {
  const { rows } = await pool.query('select id,version,filename,size from releases where ready and published and id=$1', [req.params.id]);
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
    const kind = fields.kind === 'extension' ? 'extension' : fields.kind === 'android' ? 'android' : 'app';
    const okExt = kind === 'extension' ? /\.(zip|crx|7z)$/i : kind === 'android' ? /\.apk$/i : /\.(exe|msi|zip)$/i;
    if (!okExt.test(filename) || !fields.version) { file.resume(); return; }
    job = (async () => {
      const ins = await pool.query('insert into releases(version,notes,filename,kind) values($1,$2,$3,$4) returning id', [fields.version.trim(), (fields.notes || '').trim(), filename, kind]);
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
    if (!job) return res.status(400).json({ error: 'need version + file (.exe/.msi/.zip for app, .apk for android, .zip/.crx/.7z for extension)' });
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

/* ---------- admin: overview, releases, settings ---------- */
const J = express.json({ limit: '200kb' });
app.get('/api/admin/releases', needAdmin, async (req, res) => {
  const { rows } = await pool.query(`select ${cols},published from releases where ready order by created_at desc, id desc`);
  res.json(rows);
});
app.patch('/api/admin/releases/:id', needAdmin, J, async (req, res) => {
  const b = req.body || {};
  const ver = typeof b.version === 'string' && b.version.trim() ? b.version.trim().slice(0, 40) : null;
  const notes = typeof b.notes === 'string' ? b.notes.trim().slice(0, 4000) : null;
  const pub = typeof b.published === 'boolean' ? b.published : null;
  await pool.query('update releases set version=coalesce($2,version), notes=coalesce($3,notes), published=coalesce($4,published) where id=$1', [req.params.id, ver, notes, pub]);
  res.json({ ok: true });
});
app.get('/api/admin/stats', needAdmin, async (req, res) => {
  try {
    const [tot, week, rel, days, size, med] = await Promise.all([
      pool.query('select coalesce(sum(downloads),0)::int n from releases'),
      pool.query("select count(*)::int n from downloads_log where at > now() - interval '7 days'"),
      pool.query('select count(*)::int n, coalesce(sum(size),0)::bigint bytes from releases where ready'),
      pool.query("select to_char(d,'YYYY-MM-DD') as day, count(l.id)::int n from generate_series(current_date-29, current_date, interval '1 day') d left join downloads_log l on l.at::date = d::date group by d order by d"),
      pool.query('select pg_database_size(current_database())::bigint bytes'),
      pool.query('select count(*)::int n, coalesce(sum(size),0)::bigint bytes from media where ready'),
    ]);
    res.json({
      total: tot.rows[0].n, week: week.rows[0].n,
      releases: rel.rows[0].n, releaseBytes: Number(rel.rows[0].bytes),
      media: med.rows[0].n, mediaBytes: Number(med.rows[0].bytes),
      dbBytes: Number(size.rows[0].bytes), days: days.rows,
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'db' }); }
});
app.post('/api/admin/stats/reset', needAdmin, async (req, res) => {
  await pool.query('update releases set downloads=0');
  await pool.query('delete from downloads_log');
  res.json({ ok: true });
});
app.get('/api/admin/settings', needAdmin, async (req, res) => res.json(await getSettings()));
app.put('/api/admin/settings', needAdmin, J, async (req, res) => {
  const v = cleanSettings(req.body || {});
  await pool.query("insert into settings(key,value) values('main',$1) on conflict(key) do update set value=excluded.value", [JSON.stringify(v)]);
  res.json(v);
});

/* ---------- media (screenshots + videos) ---------- */
const MEDIA_TYPES = {
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'],
  webp: ['image', 'image/webp'], gif: ['image', 'image/gif'],
  mp4: ['video', 'video/mp4'], webm: ['video', 'video/webm'],
};
const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_VIDEO = 200 * 1024 * 1024;

app.get('/api/media', async (req, res) => {
  try {
    const { rows } = await pool.query("select id,kind,filename,mime,size,caption,sort,created_at from media where ready order by sort asc, id asc");
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'db' }); }
});

app.get('/media/:id(\\d+)', async (req, res) => {
  try {
    const { rows: r } = await pool.query('select id,mime,size from media where ready and id=$1', [req.params.id]);
    const row = r[0];
    if (!row) return res.status(404).send('Not found');
    const size = Number(row.size);
    let start = 0, end = size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1] === '') start = Math.max(0, size - Number(m[2]));
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
      if (start > end || start >= size) {
        res.status(416).setHeader('Content-Range', 'bytes */' + size);
        return res.end();
      }
      status = 206;
    }
    res.status(status);
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Length', end - start + 1);
    if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    let closed = false;
    req.on('close', () => { closed = true; });
    let pos = start;
    for (let i = Math.floor(start / CHUNK); pos <= end && !closed; i++) {
      const { rows } = await pool.query('select data from media_chunks where media_id=$1 and idx=$2', [row.id, i]);
      if (!rows.length) break;
      const buf = rows[0].data, cs = i * CHUNK;
      const to = Math.min(buf.length, end - cs + 1);
      if (!res.write(buf.subarray(pos - cs, to))) await new Promise((ok) => res.once('drain', ok));
      pos = cs + to;
    }
    res.end();
  } catch (e) { console.error(e); res.destroy(); }
});

// one file per request (the admin page uploads them one by one)
app.post('/api/admin/media', needAdmin, (req, res) => {
  let bb;
  try { bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_VIDEO, files: 1 } }); }
  catch { return res.status(400).json({ error: 'bad request' }); }
  let job = null, createdId = null, bad = '';
  bb.on('file', (name, file, info) => {
    const filename = path.basename(info.filename || 'file').replace(/[^\w.\- ]/g, '_');
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const type = MEDIA_TYPES[ext];
    if (!type) { bad = 'allowed: png jpg webp gif mp4 webm'; file.resume(); return; }
    const [kind, mime] = type;
    const limit = kind === 'image' ? MAX_IMAGE : MAX_VIDEO;
    job = (async () => {
      const ins = await pool.query('insert into media(kind,filename,mime,sort) values($1,$2,$3,(select coalesce(max(sort),0)+1 from media)) returning id', [kind, filename, mime]);
      const id = (createdId = ins.rows[0].id);
      let pending = Buffer.alloc(0), idx = 0, total = 0;
      const put = (b) => pool.query('insert into media_chunks(media_id,idx,data) values($1,$2,$3)', [id, idx++, b]);
      for await (const c of file) {
        total += c.length;
        if (total > limit) { file.resume(); throw new Error('file too large'); }
        pending = pending.length ? Buffer.concat([pending, c]) : c;
        while (pending.length >= CHUNK) { await put(pending.subarray(0, CHUNK)); pending = pending.subarray(CHUNK); }
      }
      if (file.truncated) throw new Error('file too large');
      if (pending.length) await put(pending);
      await pool.query('update media set size=$2, ready=true where id=$1', [id, total]);
      return id;
    })();
    job.catch(() => {});
  });
  bb.on('close', async () => {
    if (!job) return res.status(400).json({ error: bad || 'no file' });
    try { res.json({ ok: true, id: await job }); }
    catch (e) {
      console.error(e);
      if (createdId) pool.query('delete from media where id=$1', [createdId]).catch(() => {});
      res.status(500).json({ error: e.message });
    }
  });
  req.pipe(bb);
});
app.delete('/api/admin/media/:id', needAdmin, async (req, res) => {
  await pool.query('delete from media where id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.patch('/api/admin/media/:id', needAdmin, J, async (req, res) => {
  await pool.query('update media set caption=$2 where id=$1', [req.params.id, str(req.body?.caption, 200).trim()]);
  res.json({ ok: true });
});
app.post('/api/admin/media-order', needAdmin, J, async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
  if (ids.length) await pool.query('update media m set sort=o.ord from unnest($1::int[]) with ordinality as o(id,ord) where m.id=o.id', [ids]);
  res.json({ ok: true });
});

/* ---------- phone <-> PC relay (QR link between the Android app and SPEEDING for Windows) ---------- */
require('./relay')(app);

/* ---------- static ---------- */
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(res, file) {
    // html/css/js/images: always revalidate (cheap 304 via ETag) so the page never mixes
    // a new index.html with an old cached home.css / logo (broken logo + white dialog frame)
    if (/\.(html|css|js|png|webp|ico)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
    else res.setHeader('Cache-Control', 'public, max-age=86400'); // fonts
  }
}));

init().then(() => app.listen(PORT, () => console.log('SPEEDING site on :' + PORT)))
  .catch((e) => { console.error('DB init failed', e); process.exit(1); });
