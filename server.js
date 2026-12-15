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

// If everything is inside one top folder (e.g. "mysite/index.html"), strip it.
function commonPrefix(names) {
  const first = names[0].split('/')[0];
  return names.every(n => n.includes('/') && n.split('/')[0] === first) ? first + '/' : '';
}
function safeTarget(staging, rel) {
  const target = path.resolve(staging, rel);
  if (!rel || !target.startsWith(staging + path.sep)) throw new Error('Unsafe file path: ' + rel);
  return target;
}

function renameRetry(a, b) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(a, b); } catch (e) {
      if (i >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

// Put files into a fresh folder (via fill), verify every file, then swap it live.
function deploy(slug, fill) {
  const siteDir = path.join(SITES_DIR, slug);
  const staging = path.join(siteDir, '.staging-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  try {
    const expected = fill(staging); // Map rel -> size
    let expectedBytes = 0;
    for (const [rel, size] of expected) {
      let st; try { st = fs.statSync(path.join(staging, rel)); } catch { throw new Error(`Missing on server: ${rel}. Nothing was changed.`); }
      if (st.size !== size) throw new Error(`Size mismatch: ${rel} (sent ${size}, got ${st.size}). Nothing was changed.`);
      expectedBytes += size;
    }
    const got = countFiles(staging);
    if (got.n !== expected.size || got.bytes !== expectedBytes) {
      throw new Error(`File check failed: sent ${expected.size} files, server has ${got.n}. Nothing was changed.`);
    }
    const hasIndex = fs.existsSync(path.join(staging, 'index.html'));
    // Swap: current -> previous, staging -> current
    const cur = path.join(siteDir, 'current'), prev = path.join(siteDir, 'previous');
    fs.rmSync(prev, { recursive: true, force: true });
    if (fs.existsSync(cur)) renameRetry(cur, prev);
    renameRetry(staging, cur);
    return { files: got.n, bytes: got.bytes, hasIndex };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

function deployZip(slug, zipPath) {
  return deploy(slug, staging => {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries().filter(e => !e.isDirectory && !JUNK(e.entryName.replace(/\\/g, '/')));
    if (!entries.length) throw new Error('The ZIP is empty.');
    const names = entries.map(e => e.entryName.replace(/\\/g, '/'));
    const prefix = commonPrefix(names);
    const expected = new Map();
    entries.forEach((e, i) => {
      const rel = names[i].slice(prefix.length);
      const data = e.getData();
      if (data.length !== e.header.size) throw new Error('Corrupted file in ZIP: ' + names[i]);
      const target = safeTarget(staging, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      expected.set(path.relative(staging, target), data.length);
    });
    return expected;
  });
}

// files: multer files (same order as manifest), manifest: [{p: relPath, s: size}]
function deployFiles(slug, files, manifest) {
  return deploy(slug, staging => {
    if (!Array.isArray(manifest) || manifest.length !== files.length) {
      throw new Error(`Upload incomplete: browser listed ${manifest ? manifest.length : 0} files, server received ${files.length}. Nothing was changed.`);
    }
    const names = manifest.map(m => String(m.p).replace(/\\/g, '/').replace(/^\/+/, ''));
    const prefix = commonPrefix(names);
    const expected = new Map();
    files.forEach((f, i) => {
      if (f.size !== manifest[i].s) throw new Error(`File arrived damaged: ${names[i]}. Nothing was changed.`);
      const rel = names[i].slice(prefix.length);
      const target = safeTarget(staging, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(f.path, target);
      expected.set(path.relative(staging, target), manifest[i].s);
    });
    return expected;
  });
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

const CSS = `*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f4f5f7;color:#1c1f24}
header{background:#14161a;color:#fff;padding:14px 24px;display:flex;justify-content:space-between;align-items:center}
header a{color:#cfd3da;text-decoration:none}main{max-width:960px;margin:24px auto;padding:0 16px}
.card{background:#fff;border:1px solid #e3e5e9;border-radius:12px;padding:20px 22px;margin-bottom:16px}
h1{font-size:19px;margin:0}h2{font-size:17px;margin:0 0 4px}label{display:block;font-size:13px;color:#555;margin:10px 0 4px}
input[type=text],input[type=password],textarea{width:100%;padding:10px 11px;border:1px solid #cfd3da;border-radius:8px;font:inherit}
button,.btn{background:#2457e6;color:#fff;border:0;border-radius:8px;padding:9px 15px;font:inherit;font-size:14px;cursor:pointer;text-decoration:none;display:inline-block;margin:0}
.btn.gray,button.gray{background:#eceef2;color:#1c1f24}button.red{background:#d43c3c}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.center{justify-content:center}.muted{color:#6b717c;font-size:13px}.right{text-align:right}
.msg{padding:11px 14px;border-radius:8px;margin-bottom:16px}.ok{background:#e3f6e8;color:#1b6b34}.err{background:#fde8e8;color:#9b1c1c}
.site-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.doms a{color:#2457e6;font-size:14px;margin-right:12px;text-decoration:none}.tag{font-size:11px;background:#eef2ff;color:#2457e6;padding:2px 7px;border-radius:20px;vertical-align:middle}
.add{display:grid;grid-template-columns:2fr 1.3fr auto;gap:12px;align-items:end}.add .full{grid-column:1/-1;margin:0}
@media(max-width:640px){.add{grid-template-columns:1fr}}.check{display:flex;gap:6px;align-items:center}
.drop{margin-top:14px;border:2px dashed #c9cfda;border-radius:10px;padding:18px;text-align:center;background:#fafbfc;transition:.15s}
.drop p{margin:0 0 12px}.drop.over{border-color:#2457e6;background:#eef2ff}.drop.busy{pointer-events:none;opacity:.85}
.bar{height:6px;background:#e6e8ec;border-radius:6px;margin-top:12px;overflow:hidden;display:none}.drop.busy .bar{display:block}.bar i{display:block;height:100%;width:0;background:#2457e6;transition:width .2s}
.status{margin-top:8px}details{margin-top:14px}summary{cursor:pointer;color:#2457e6;font-size:14px}code{background:#f0f1f4;padding:1px 5px;border-radius:4px}`;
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

const CLIENT_JS = `
const JUNK = n => /(^|\\/)(\\.DS_Store|Thumbs\\.db|desktop\\.ini)$/.test(n) || n.startsWith('__MACOSX/');
async function walk(entry, prefix, out) {
  if (entry.isFile) {
    const f = await new Promise((r, j) => entry.file(r, j));
    out.push({ file: f, path: prefix + f.name });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((r, j) => reader.readEntries(r, j));
      for (const e of batch) await walk(e, prefix + entry.name + '/', out);
    } while (batch.length);
  }
}
async function filesFromDrop(dt) {
  const out = [], entries = [];
  for (const item of dt.items) { const e = item.webkitGetAsEntry && item.webkitGetAsEntry(); if (e) entries.push(e); }
  if (entries.length) { for (const e of entries) await walk(e, '', out); }
  else for (const f of dt.files) out.push({ file: f, path: f.name });
  return out;
}
function fromInput(input) {
  return [...input.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name }));
}
function fmt(b) { return b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(1) + ' MB'; }
function upload(zone, list) {
  list = list.filter(x => !JUNK(x.path));
  const status = zone.querySelector('.status'), bar = zone.querySelector('.bar > i');
  if (!list.length) { status.textContent = 'No files found.'; return; }
  const slug = zone.dataset.slug;
  const isZip = list.length === 1 && /\\.zip$/i.test(list[0].path);
  const total = list.reduce((a, x) => a + x.file.size, 0);
  const fd = new FormData();
  let url = '/sites/' + slug + '/upload';
  if (isZip) fd.append('zip', list[0].file);
  else {
    url = '/sites/' + slug + '/upload-files';
    fd.append('manifest', JSON.stringify(list.map(x => ({ p: x.path, s: x.file.size }))));
    for (const x of list) fd.append('files', x.file, x.path.split('/').pop());
  }
  zone.classList.add('busy');
  status.textContent = (isZip ? 'Uploading ZIP' : 'Uploading ' + list.length + ' files') + ' (' + fmt(total) + ')...';
  const xhr = new XMLHttpRequest();
  xhr.open('POST', url);
  xhr.setRequestHeader('Accept', 'application/json');
  xhr.upload.onprogress = e => { if (e.lengthComputable) { bar.style.width = (e.loaded / e.total * 100) + '%'; if (e.loaded === e.total) status.textContent = 'Checking every file...'; } };
  xhr.onload = () => {
    let r = {}; try { r = JSON.parse(xhr.responseText); } catch { r = { ok: false, msg: 'Server error (' + xhr.status + ')' }; }
    location.href = '/?' + (r.ok ? 'ok=' : 'err=') + encodeURIComponent(r.msg) + '#' + slug;
  };
  xhr.onerror = () => { zone.classList.remove('busy'); status.textContent = 'Network error. Nothing was changed. Try again.'; };
  xhr.send(fd);
}
document.querySelectorAll('.drop').forEach(zone => {
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async e => { e.preventDefault(); zone.classList.remove('over'); upload(zone, await filesFromDrop(e.dataTransfer)); });
  zone.querySelectorAll('input[type=file]').forEach(inp => inp.addEventListener('change', () => upload(zone, fromInput(inp))));
});
`;

app.get('/', (req, res) => {
  const db = loadDb();
  const sites = db.sites.map(s => {
    const main = siteDomains(s);
    const doms = main.map(d => `<a href="https://${esc(d)}" target="_blank">${esc(d)}</a>`).join('');
    const hasPrev = fs.existsSync(path.join(SITES_DIR, s.slug, 'previous'));
    return `<section class="card" id="${esc(s.slug)}">
<div class="site-head"><div><h2>${esc(s.name || s.slug)}${s.spa ? ' <span class="tag">SPA</span>' : ''}</h2><div class="doms">${doms}</div></div>
<div class="muted right">${s.lastDeploy ? `Updated ${esc(new Date(s.lastDeploy).toLocaleString())}<br>${s.files} files · ${fmtBytes(s.bytes)}` : 'Empty: upload files'}</div></div>
<div class="drop" data-slug="${esc(s.slug)}">
<p><b>Drop your website folder or files here</b><br><span class="muted">or a ZIP. Everything is checked before going live.</span></p>
<div class="row center"><label class="btn">Choose folder<input type="file" webkitdirectory directory multiple hidden></label>
<label class="btn gray">Choose files<input type="file" multiple hidden></label></div>
<div class="bar"><i></i></div><div class="status muted"></div></div>
<details><summary>Settings</summary>
<form method="post" action="/sites/${esc(s.slug)}/settings">
<label>Site name</label><input type="text" name="name" value="${esc(s.name || s.slug)}">
<label>Extra domains (one per line). The test link ${esc(s.slug)}.${esc(BASE_DOMAIN)} always works.</label>
<textarea name="domains" rows="3">${esc((s.domains || []).join('\n'))}</textarea>
<label class="check"><input type="checkbox" name="spa" ${s.spa ? 'checked' : ''}> Single Page App (React/Vue: unknown URLs open index.html)</label>
<p><button>Save settings</button></p></form>
<div class="row">${s.lastDeploy ? `<a class="btn gray" href="/sites/${esc(s.slug)}/backup">Download backup</a>` : ''}
${hasPrev ? `<form method="post" action="/sites/${esc(s.slug)}/rollback" onsubmit="return confirm('Go back to the previous upload?')"><button class="gray">Undo last upload</button></form>` : ''}
<form method="post" action="/sites/${esc(s.slug)}/delete" onsubmit="return confirm('Delete ${esc(s.name || s.slug)} and all its files?')"><button class="red">Delete site</button></form></div>
</details></section>`;
  }).join('');
  res.send(page('Erpli Hosting', `<header><h1>Erpli Hosting</h1><span><span class="muted">${db.sites.length} sites</span> &nbsp; <a href="/logout">Log out</a></span></header><main>
${req.query.ok ? `<div class="msg ok">${esc(req.query.ok)}</div>` : ''}${req.query.err ? `<div class="msg err">${esc(req.query.err)}</div>` : ''}
<section class="card"><h2>Add a site</h2><form method="post" action="/sites" class="add">
<div><label>Domain</label><input type="text" name="domain" placeholder="clientsite.com  or  clientname.${esc(BASE_DOMAIN)}" required></div>
<div><label>Site name (optional)</label><input type="text" name="name" placeholder="Client Name"></div>
<div class="end"><button>Add site</button></div>
<label class="check full"><input type="checkbox" name="spa"> Single Page App (React/Vue)</label></form>
<p class="muted">For a client domain like <code>clientsite.com</code>: in the client's DNS add an <b>A record</b> for <code>@</code> and <code>www</code> pointing to your server IP. <code>www.</code> is added automatically.</p></section>
${sites || '<p class="muted">No sites yet. Add one above.</p>'}</main>
<script>${CLIENT_JS}</script>`));
});

function cleanDomains(text, db, selfSlug) {
  const domains = parseDomains(text);
  for (const d of domains) {
    if (!DOMAIN_RE.test(d)) throw new Error('Not a valid domain: ' + d);
    if (d === PANEL_HOST || d === BASE_DOMAIN || d === 'www.' + BASE_DOMAIN) throw new Error(`${d} can't be used for a client site.`);
    const owner = db.sites.find(s => s.slug !== selfSlug && siteDomains(s).includes(d));
    if (owner) throw new Error(`${d} is already used by ${owner.name || owner.slug}.`);
  }
  return domains;
}

app.post('/sites', (req, res) => {
  const db = loadDb();
  const domain = parseDomains(req.body.domain)[0] || '';
  if (!DOMAIN_RE.test(domain)) return back(res, null, 'Please type a domain, like clientsite.com or clientname.' + BASE_DOMAIN);
  let slug, domains = [];
  const sub = domain.endsWith('.' + BASE_DOMAIN) ? domain.slice(0, -BASE_DOMAIN.length - 1) : null;
  if (sub && !sub.includes('.')) {
    slug = sub; // test link only, e.g. client.erpli.com
  } else {
    const bare = domain.replace(/^www\./, '');
    slug = bare.split('.')[0].replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'site';
    domains = [bare];
    if (bare.split('.').length === 2) domains.push('www.' + bare);
  }
  if (!SLUG_RE.test(slug)) return back(res, null, 'That domain name has unusual characters.');
  const reserved = [PANEL_HOST.split('.')[0], 'www', 'epanel'];
  let base = slug, i = 2;
  while (findSite(db, slug) || reserved.includes(slug)) {
    if (sub && !domains.length) return back(res, null, `${domain} is already taken.`);
    slug = `${base}-${i++}`;
  }
  try { domains = cleanDomains(domains.join('\n'), db, slug); } catch (e) { return back(res, null, e.message); }
  const site = { slug, name: String(req.body.name || '').trim().slice(0, 60) || domain, domains, spa: !!req.body.spa, created: new Date().toISOString() };
  db.sites.unshift(site); saveDb(db); writeTraefikSite(site);
  res.redirect('/?ok=' + encodeURIComponent(`${site.name} added. Now drop its files below.`) + '#' + slug);
});

app.post('/sites/:slug/settings', (req, res) => {
  const db = loadDb(); const site = findSite(db, req.params.slug);
  if (!site) return back(res, null, 'Site not found.');
  try { site.domains = cleanDomains(req.body.domains, db, site.slug); } catch (e) { return back(res, null, e.message); }
  site.name = String(req.body.name || '').trim().slice(0, 60) || site.slug;
  site.spa = !!req.body.spa; saveDb(db); writeTraefikSite(site);
  back(res, `Saved ${site.name}.`);
});

const wantsJson = req => String(req.headers.accept || '').includes('application/json');
function reply(req, res, ok, msg) {
  if (wantsJson(req)) return res.json({ ok, msg });
  back(res, ok ? msg : null, ok ? null : msg);
}
function finishUpload(req, res, site, db, run) {
  try {
    const r = run();
    Object.assign(site, { lastDeploy: new Date().toISOString(), files: r.files, bytes: r.bytes });
    saveDb(db);
    reply(req, res, true, `${site.name || site.slug} is live. All ${r.files} files checked (${fmtBytes(r.bytes)}).${r.hasIndex ? '' : ' Warning: no index.html found at the top.'}`);
  } catch (e) { reply(req, res, false, 'Upload not applied: ' + e.message); }
}

app.post('/sites/:slug/upload', (req, res) => {
  upload.single('zip')(req, res, err => {
    const tmp = req.file && req.file.path;
    const done = () => { if (tmp) fs.rmSync(tmp, { force: true }); };
    if (err) { done(); return reply(req, res, false, err.code === 'LIMIT_FILE_SIZE' ? `ZIP is bigger than ${MAX_UPLOAD_MB} MB.` : 'Upload failed: ' + err.message); }
    const db = loadDb(); const site = findSite(db, req.params.slug);
    if (!site) { done(); return reply(req, res, false, 'Site not found.'); }
    if (!tmp) return reply(req, res, false, 'Please choose a ZIP file.');
    finishUpload(req, res, site, db, () => deployZip(site.slug, tmp));
    done();
  });
});

const uploadMany = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1048576, files: 50000, fieldSize: 64 * 1048576 } });
app.post('/sites/:slug/upload-files', (req, res) => {
  uploadMany.array('files')(req, res, err => {
    const files = req.files || [];
    const done = () => files.forEach(f => fs.rmSync(f.path, { force: true }));
    if (err) { done(); return reply(req, res, false, 'Upload failed: ' + err.message); }
    const db = loadDb(); const site = findSite(db, req.params.slug);
    if (!site) { done(); return reply(req, res, false, 'Site not found.'); }
    let manifest; try { manifest = JSON.parse(req.body.manifest || '[]'); } catch { manifest = null; }
    finishUpload(req, res, site, db, () => deployFiles(site.slug, files, manifest));
    done();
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
