// Erpli Hosting Panel: upload a ZIP, pick a domain, site is live.
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = process.env.DATA_DIR || '/data';
const SITES_DIR = path.join(DATA, 'sites');
const TMP_DIR = path.join(DATA, 'tmp');
const DB_FILE = path.join(DATA, 'sites.json');
const TRAEFIK_DIR = process.env.TRAEFIK_DIR || '/traefik';
const PANEL_HOST = (process.env.PANEL_HOST || 'panel.erpli.com').toLowerCase();
const BASE_DOMAIN = (process.env.BASE_DOMAIN || 'erpli.com').toLowerCase();
const UPSTREAM = process.env.UPSTREAM_URL || 'http://erpli-hosting-panel:3000';
const CERT_RESOLVER = process.env.CERT_RESOLVER || 'letsencrypt';
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '1024', 10);
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('erpli:' + ADMIN_PASSWORD).digest('hex');
const PORT = process.env.PORT || 3000;

if (!ADMIN_PASSWORD) console.warn('WARNING: ADMIN_PASSWORD is not set. Login is disabled until you set it.');

for (const d of [SITES_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------- tiny JSON database ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return { sites: [] }; }
}
function saveDb(db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function findSite(db, slug) { return db.sites.find(s => s.slug === slug); }
function hostMap() {
  const map = new Map();
  for (const s of loadDb().sites) for (const d of siteDomains(s)) map.set(d, s);
  return map;
}
function siteDomains(s) { return [`${s.slug}.${BASE_DOMAIN}`, ...(s.domains || [])]; }

// ---------- Traefik config (Coolify's proxy picks these up automatically) ----------
function writeTraefikBase() {
  try {
    fs.mkdirSync(TRAEFIK_DIR, { recursive: true });
    const yml = `http:
  middlewares:
    erpli-https-redirect:
      redirectScheme:
        scheme: https
        permanent: true
  services:
    erpli-sites:
      loadBalancer:
        servers:
          - url: "${UPSTREAM}"
`;
    fs.writeFileSync(path.join(TRAEFIK_DIR, 'erpli-base.yaml'), yml);
  } catch (e) { console.warn('Could not write Traefik base config:', e.message); }
}
function writeTraefikSite(site) {
  try {
    let routers = '';
    siteDomains(site).forEach((d, i) => {
      const n = `erpli-${site.slug}-${i}`;
      routers += `    ${n}:
      rule: "Host(\`${d}\`)"
      entryPoints: [https]
      service: erpli-sites
      tls:
        certResolver: ${CERT_RESOLVER}
    ${n}-http:
      rule: "Host(\`${d}\`)"
      entryPoints: [http]
      middlewares: [erpli-https-redirect]
      service: erpli-sites
`;
    });
    fs.writeFileSync(path.join(TRAEFIK_DIR, `erpli-site-${site.slug}.yaml`), `http:\n  routers:\n${routers}`);
  } catch (e) { console.warn('Could not write Traefik site config:', e.message); }
}
function removeTraefikSite(slug) {
  try { fs.rmSync(path.join(TRAEFIK_DIR, `erpli-site-${slug}.yaml`), { force: true }); } catch {}
}

// ---------- auth ----------
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('hex'); }
function makeToken() { const exp = Date.now() + 7 * 864e5; return `${exp}.${sign(String(exp))}`; }
function validToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- helpers ----------
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function parseDomains(text) {
  return [...new Set(String(text || '').toLowerCase().split(/[\s,]+/).map(d => d.replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean))];
}
function countFiles(dir) {
  let n = 0, bytes = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = countFiles(p); n += r.n; bytes += r.bytes; }
    else { n++; bytes += fs.statSync(p).size; }
  }
  return { n, bytes };
}
const JUNK = n => n.startsWith('__MACOSX/') || n.split('/').pop() === '.DS_Store' || n.split('/').pop() === 'Thumbs.db';
function fmtBytes(b) { if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(1) + ' KB'; return (b / 1048576).toFixed(1) + ' MB'; }

// Extract ZIP into a fresh folder and verify every file arrived.
function deployZip(slug, zipPath) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter(e => !e.isDirectory && !JUNK(e.entryName.replace(/\\/g, '/')));
  if (!entries.length) throw new Error('The ZIP is empty.');

  // If everything is inside one top folder (e.g. "mysite/index.html"), strip it.
  const names = entries.map(e => e.entryName.replace(/\\/g, '/'));
  let prefix = '';
  const first = names[0].split('/')[0];
  if (names.every(n => n.includes('/') && n.split('/')[0] === first)) prefix = first + '/';

  const siteDir = path.join(SITES_DIR, slug);
  const staging = path.join(siteDir, '.staging-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  let expectedBytes = 0;
  try {
    for (let i = 0; i < entries.length; i++) {
      const rel = names[i].slice(prefix.length);
      const target = path.resolve(staging, rel);
      if (!target.startsWith(staging + path.sep)) throw new Error('Unsafe path in ZIP: ' + names[i]);
      const data = entries[i].getData();
      if (data.length !== entries[i].header.size) throw new Error('Corrupted file in ZIP: ' + names[i]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      expectedBytes += data.length;
    }
    const got = countFiles(staging);
    if (got.n !== entries.length || got.bytes !== expectedBytes) {
      throw new Error(`File check failed: ZIP has ${entries.length} files (${expectedBytes} bytes), server has ${got.n} files (${got.bytes} bytes). Nothing was changed.`);
    }
    const hasIndex = fs.existsSync(path.join(staging, 'index.html'));
    // Swap: current -> previous, staging -> current
    const cur = path.join(siteDir, 'current'), prev = path.join(siteDir, 'previous');
    fs.rmSync(prev, { recursive: true, force: true });
    if (fs.existsSync(cur)) fs.renameSync(cur, prev);
    fs.renameSync(staging, cur);
    return { files: got.n, bytes: got.bytes, hasIndex };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1048576 } });

function hostOf(req) { return String(req.headers.host || '').toLowerCase().replace(/:\d+$/, ''); }
const isPanel = h => h === PANEL_HOST || h === 'localhost' || h === '127.0.0.1';

// Client websites
app.use((req, res, next) => {
  const host = hostOf(req);
  if (isPanel(host)) return next();
  const site = hostMap().get(host);
  if (!site) return res.status(404).type('html').send(`<h1>Site not found</h1><p>${esc(host)} is not set up on this server.</p>`);
  const root = path.join(SITES_DIR, site.slug, 'current');
  if (!fs.existsSync(root)) return res.status(503).type('html').send('<h1>Coming soon</h1>');
  let p;
  try { p = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
  const file = path.resolve(root, '.' + p);
  if (file !== root && !file.startsWith(root + path.sep)) return res.status(403).end();
  if (p.split('/').some(seg => seg.startsWith('.') && seg !== '.well-known')) return res.status(404).end();
  const send = f => res.sendFile(f, { dotfiles: 'allow', maxAge: f.endsWith('.html') ? 0 : '1h' });
  const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
  if (isFile(file)) return send(file);
  if (isFile(path.join(file, 'index.html'))) return send(path.join(file, 'index.html'));
  if (isFile(file + '.html')) return send(file + '.html');
  if (site.spa && isFile(path.join(root, 'index.html'))) return send(path.join(root, 'index.html'));
  if (isFile(path.join(root, '404.html'))) return res.status(404).sendFile(path.join(root, '404.html'));
  res.status(404).type('html').send('<h1>404 - Page not found</h1>');
});

// ---------- panel ----------
app.use(express.urlencoded({ extended: false }));

const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f5f6f8;color:#1c1f24}
header{background:#14161a;color:#fff;padding:14px 24px;display:flex;justify-content:space-between;align-items:center}
header a{color:#cfd3da;text-decoration:none}main{max-width:1000px;margin:24px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e3e5e9;border-radius:10px;padding:18px 20px;margin-bottom:16px}
h1{font-size:20px;margin:0}h2{font-size:16px;margin:0 0 12px}label{display:block;font-size:13px;color:#555;margin:10px 0 4px}
input[type=text],input[type=password],textarea{width:100%;padding:9px 10px;border:1px solid #cfd3da;border-radius:6px;font:inherit}
button,.btn{background:#2457e6;color:#fff;border:0;border-radius:6px;padding:8px 14px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.btn.gray,button.gray{background:#e8eaee;color:#1c1f24}button.red{background:#d43c3c}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:#6b717c;font-size:13px}
.msg{padding:10px 14px;border-radius:6px;margin-bottom:16px}.ok{background:#e3f6e8;color:#1b6b34}.err{background:#fde8e8;color:#9b1c1c}
.site-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}.dom a{color:#2457e6}
details{margin-top:12px}summary{cursor:pointer;color:#2457e6;font-size:14px}code{background:#f0f1f4;padding:1px 5px;border-radius:4px}`;
const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;

app.get('/login', (req, res) => res.send(page('Login', `<main style="max-width:380px;margin-top:80px"><div class="card"><h1>Erpli Hosting</h1>
${req.query.e ? '<div class="msg err" style="margin-top:12px">Wrong username or password.</div>' : ''}
<form method="post" action="/login"><label>Username</label><input type="text" name="user" autofocus>
<label>Password</label><input type="password" name="pass"><p><button>Log in</button></p></form></div></main>`)));

app.post('/login', async (req, res) => {
  if (ADMIN_PASSWORD && safeEq(req.body.user || '', ADMIN_USER) && safeEq(req.body.pass || '', ADMIN_PASSWORD)) {
    res.setHeader('Set-Cookie', `sess=${makeToken()}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax${req.secure ? '; Secure' : ''}`);
    return res.redirect('/');
  }
  await new Promise(r => setTimeout(r, 1000));
  res.redirect('/login?e=1');
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie', 'sess=; Path=/; Max-Age=0'); res.redirect('/login'); });

app.use((req, res, next) => validToken(getCookie(req, 'sess')) ? next() : res.redirect('/login'));

const back = (res, ok, err) => res.redirect('/?' + (ok ? 'ok=' + encodeURIComponent(ok) : 'err=' + encodeURIComponent(err)));

app.get('/', (req, res) => {
  const db = loadDb();
  const sites = db.sites.map(s => {
    const doms = siteDomains(s).map(d => `<a href="https://${esc(d)}" target="_blank">${esc(d)}</a>`).join(' · ');
    const hasPrev = fs.existsSync(path.join(SITES_DIR, s.slug, 'previous'));
    return `<div class="card"><div class="site-head"><div><h2>${esc(s.slug)} ${s.spa ? '<span class="muted">(SPA)</span>' : ''}</h2>
<div class="dom">${doms}</div>
<div class="muted" style="margin-top:6px">${s.lastDeploy ? `Last upload: ${esc(new Date(s.lastDeploy).toLocaleString())} · ${s.files} files · ${fmtBytes(s.bytes)}` : 'No files uploaded yet'}</div></div>
<form class="row" method="post" action="/sites/${esc(s.slug)}/upload" enctype="multipart/form-data">
<input type="file" name="zip" accept=".zip" required><button>Upload ZIP</button></form></div>
<details><summary>More options</summary>
<form method="post" action="/sites/${esc(s.slug)}/settings"><label>Client domains (one per line, e.g. client.com and www.client.com)</label>
<textarea name="domains" rows="2">${esc((s.domains || []).join('\n'))}</textarea>
<label><input type="checkbox" name="spa" ${s.spa ? 'checked' : ''}> Single Page App (send unknown URLs to index.html)</label>
<p><button>Save</button></p></form>
<div class="row">${s.lastDeploy ? `<a class="btn gray" href="/sites/${esc(s.slug)}/backup">Download backup</a>` : ''}
${hasPrev ? `<form method="post" action="/sites/${esc(s.slug)}/rollback" onsubmit="return confirm('Go back to the previous upload?')"><button class="gray">Undo last upload</button></form>` : ''}
<form method="post" action="/sites/${esc(s.slug)}/delete" onsubmit="return confirm('Delete ${esc(s.slug)} and all its files?')"><button class="red">Delete site</button></form></div>
</details></div>`;
  }).join('');
  res.send(page('Erpli Hosting', `<header><h1>Erpli Hosting</h1><a href="/logout">Log out</a></header><main>
${req.query.ok ? `<div class="msg ok">${esc(req.query.ok)}</div>` : ''}${req.query.err ? `<div class="msg err">${esc(req.query.err)}</div>` : ''}
<div class="card"><h2>Add a new site</h2><form method="post" action="/sites">
<label>Short name (becomes <code>name.${esc(BASE_DOMAIN)}</code>)</label><input type="text" name="slug" placeholder="clientname" required>
<label>Client domains (optional, one per line)</label><textarea name="domains" rows="2" placeholder="client.com&#10;www.client.com"></textarea>
<label><input type="checkbox" name="spa"> Single Page App (React/Vue)</label>
<p><button>Add site</button></p></form>
<p class="muted">Client domains: point an <b>A record</b> to this server's IP before adding them, so SSL works.</p></div>
${sites || '<p class="muted">No sites yet.</p>'}</main>`));
});

function cleanDomains(text, db, selfSlug) {
  const domains = parseDomains(text);
  for (const d of domains) {
    if (!DOMAIN_RE.test(d)) throw new Error('Not a valid domain: ' + d);
    if (d === PANEL_HOST) throw new Error('That domain is used by the panel.');
    const owner = db.sites.find(s => s.slug !== selfSlug && siteDomains(s).includes(d));
    if (owner) throw new Error(`${d} is already used by ${owner.slug}.`);
  }
  return domains;
}

app.post('/sites', (req, res) => {
  const db = loadDb();
  const slug = String(req.body.slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) return back(res, null, 'Short name: use only a-z, 0-9 and dashes.');
  if (slug === PANEL_HOST.split('.')[0] || findSite(db, slug)) return back(res, null, 'That name is already taken.');
  let domains;
  try { domains = cleanDomains(req.body.domains, db, slug); } catch (e) { return back(res, null, e.message); }
  const site = { slug, domains, spa: !!req.body.spa, created: new Date().toISOString() };
  db.sites.push(site); saveDb(db); writeTraefikSite(site);
  back(res, `Site ${slug} added. Now upload its ZIP.`);
});

app.post('/sites/:slug/settings', (req, res) => {
  const db = loadDb(); const site = findSite(db, req.params.slug);
  if (!site) return back(res, null, 'Site not found.');
  try { site.domains = cleanDomains(req.body.domains, db, site.slug); } catch (e) { return back(res, null, e.message); }
  site.spa = !!req.body.spa; saveDb(db); writeTraefikSite(site);
  back(res, `Saved ${site.slug}.`);
});

app.post('/sites/:slug/upload', (req, res) => {
  upload.single('zip')(req, res, err => {
    const tmp = req.file && req.file.path;
    const done = () => { if (tmp) fs.rmSync(tmp, { force: true }); };
    if (err) { done(); return back(res, null, err.code === 'LIMIT_FILE_SIZE' ? `ZIP is bigger than ${MAX_UPLOAD_MB} MB.` : 'Upload failed: ' + err.message); }
    const db = loadDb(); const site = findSite(db, req.params.slug);
    if (!site) { done(); return back(res, null, 'Site not found.'); }
    if (!tmp) return back(res, null, 'Please choose a ZIP file.');
    try {
      const r = deployZip(site.slug, tmp);
      Object.assign(site, { lastDeploy: new Date().toISOString(), files: r.files, bytes: r.bytes });
      saveDb(db);
      back(res, `${site.slug} is live. All ${r.files} files checked (${fmtBytes(r.bytes)}).${r.hasIndex ? '' : ' Warning: no index.html at the top of the ZIP.'}`);
    } catch (e) { back(res, null, 'Upload not applied: ' + e.message); }
    finally { done(); }
  });
});

app.post('/sites/:slug/rollback', (req, res) => {
  const db = loadDb(); const site = findSite(db, req.params.slug);
  if (!site) return back(res, null, 'Site not found.');
  const dir = path.join(SITES_DIR, site.slug), cur = path.join(dir, 'current'), prev = path.join(dir, 'previous'), swap = path.join(dir, '.swap');
  if (!fs.existsSync(prev)) return back(res, null, 'No previous upload to go back to.');
  fs.rmSync(swap, { recursive: true, force: true });
  if (fs.existsSync(cur)) fs.renameSync(cur, swap);
  fs.renameSync(prev, cur);
  if (fs.existsSync(swap)) fs.renameSync(swap, prev);
  const c = countFiles(cur); Object.assign(site, { lastDeploy: new Date().toISOString(), files: c.n, bytes: c.bytes }); saveDb(db);
  back(res, `${site.slug} is back to the previous upload.`);
});

app.get('/sites/:slug/backup', (req, res) => {
  const site = findSite(loadDb(), req.params.slug);
  const cur = site && path.join(SITES_DIR, site.slug, 'current');
  if (!site || !fs.existsSync(cur)) return back(res, null, 'Nothing to back up.');
  const zip = new AdmZip(); zip.addLocalFolder(cur);
  res.attachment(`${site.slug}-${new Date().toISOString().slice(0, 10)}.zip`).send(zip.toBuffer());
});

app.post('/sites/:slug/delete', (req, res) => {
  const db = loadDb(); const site = findSite(db, req.params.slug);
  if (!site) return back(res, null, 'Site not found.');
  db.sites = db.sites.filter(s => s.slug !== site.slug); saveDb(db);
  removeTraefikSite(site.slug);
  fs.rmSync(path.join(SITES_DIR, site.slug), { recursive: true, force: true });
  back(res, `Deleted ${site.slug}.`);
});

writeTraefikBase();
for (const s of loadDb().sites) writeTraefikSite(s);
app.listen(PORT, () => console.log(`Erpli Hosting Panel on :${PORT} (panel: ${PANEL_HOST})`));
