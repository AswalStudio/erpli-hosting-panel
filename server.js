// Erpli Hosting Panel: upload a site, give it a domain, it's live with SSL.
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const fs = require('fs');
const os = require('os');
const tls = require('tls');
const dns = require('dns').promises;
const path = require('path');
const crypto = require('crypto');
const V = require('./views');

const DATA = path.resolve(process.env.DATA_DIR || '/data');
const SITES_DIR = path.join(DATA, 'sites');
const TMP_DIR = path.join(DATA, 'tmp');
const LOG_DIR = path.join(DATA, 'logs');
const DB_FILE = path.join(DATA, 'sites.json');
const AUTH_FILE = path.join(DATA, 'auth.json');
const TRAEFIK_DIR = process.env.TRAEFIK_DIR || '/traefik';
const PANEL_HOST = (process.env.PANEL_HOST || 'panel.erpli.com').toLowerCase();
const BASE_DOMAIN = (process.env.BASE_DOMAIN || 'erpli.com').toLowerCase();
const UPSTREAM = process.env.UPSTREAM_URL || 'http://erpli-hosting-panel:3000';
const CERT_RESOLVER = process.env.CERT_RESOLVER || 'letsencrypt';
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '1024', 10);
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ENV_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SERVER_IP = process.env.SERVER_IP || '';
const PORT = process.env.PORT || 3000;
const FILE_HISTORY_KEEP = 5;      // old copies kept per edited file
const LOG_MAX_BYTES = 5 * 1048576; // per site log before it rotates

for (const d of [SITES_DIR, TMP_DIR, LOG_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------- tiny JSON database ----------
function loadDb() {
  let db; try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { db = {}; }
  db.sites = db.sites || []; db.activity = db.activity || [];
  return db;
}
function saveDb(db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function findSite(db, slug) { return db.sites.find(s => s.slug === slug); }
function siteDomains(s) { return [`${s.slug}.${BASE_DOMAIN}`, ...(s.domains || [])]; }
function hostMap() {
  const map = new Map();
  for (const s of loadDb().sites) for (const d of siteDomains(s)) map.set(d, s);
  return map;
}
// Activity feed (newest first, capped). type: deploy | files | site | auth
function logActivity(db, type, slug, text) {
  db.activity.unshift({ t: new Date().toISOString(), type, slug: slug || null, text });
  db.activity = db.activity.slice(0, 500);
}
function addActivity(type, slug, text) { const db = loadDb(); logActivity(db, type, slug, text); saveDb(db); }

// ---------- Traefik config (Coolify's proxy picks these up automatically) ----------
function writeTraefikBase() {
  try {
    fs.mkdirSync(TRAEFIK_DIR, { recursive: true });
    fs.writeFileSync(path.join(TRAEFIK_DIR, 'erpli-base.yaml'), `http:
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
`);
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
// Password comes from ADMIN_PASSWORD until it's changed in the panel; then a salted hash in auth.json wins.
function loadAuth() { try { return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch { return {}; } }
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function passwordSet() { return !!(loadAuth().hash || ENV_PASSWORD); }
function checkPassword(pw) {
  const a = loadAuth();
  if (a.hash) return safeEq(hashPw(pw, a.salt), a.hash);
  return !!ENV_PASSWORD && safeEq(pw, ENV_PASSWORD);
}
function setPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(AUTH_FILE, JSON.stringify({ salt, hash: hashPw(pw, salt), changed: new Date().toISOString() }));
}
// Signing key changes when the password changes, so old logins stop working.
function secret() {
  const a = loadAuth();
  return (process.env.SESSION_SECRET || 'erpli') + ':' + (a.hash || crypto.createHash('sha256').update(ENV_PASSWORD).digest('hex'));
}
function sign(v) { return crypto.createHmac('sha256', secret()).update(v).digest('hex'); }
function makeToken(days) { const exp = Date.now() + days * 864e5; return `${exp}.${sign(String(exp))}`; }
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
// Lock a visitor out for 15 minutes after 5 wrong tries.
const LOCK_TRIES = 5, LOCK_MS = 15 * 60e3;
const fails = new Map(); // ip -> { n, until }
function lockedFor(ip) { const f = fails.get(ip); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60e3) : 0; }
function noteFail(ip) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until && f.until < Date.now()) { f.n = 0; f.until = 0; }
  f.n++; if (f.n >= LOCK_TRIES) f.until = Date.now() + LOCK_MS;
  fails.set(ip, f); return LOCK_TRIES - f.n;
}

// ---------- helpers ----------
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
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
const fmtBytes = V.fmtBytes;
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
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function siteStatus(s) {
  if (s.stopped) return 'stopped';
  if (!fs.existsSync(path.join(SITES_DIR, s.slug, 'current'))) return 'empty';
  return 'live';
}

// ---------- deploy (unchanged logic: stage, verify every file, swap) ----------
function deploy(slug, fill) {
  const siteDir = path.join(SITES_DIR, slug);
  const staging = path.join(siteDir, '.staging-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  try {
    const expected = fill(staging);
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

// ---------- server stats ----------
let cpuPct = 0, lastCpu = cpuTimes();
function cpuTimes() { let idle = 0, total = 0; for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; } return { idle, total }; }
setInterval(() => {
  const now = cpuTimes(), dt = now.total - lastCpu.total;
  cpuPct = dt > 0 ? Math.round((1 - (now.idle - lastCpu.idle) / dt) * 100) : 0;
  lastCpu = now;
}, 3000).unref();
// Keep one sample per minute for the last 24 hours (1440 points, a few KB on disk).
const STATS_FILE = path.join(DATA, 'stats-history.json');
let history = [];
try { history = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch {}
const pct = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;
function sample() {
  const s = serverStats();
  history.push({ t: Date.now(), cpu: s.cpu, mem: pct(s.mem.used, s.mem.total), disk: s.disk ? pct(s.disk.used, s.disk.total) : 0 });
  const cutoff = Date.now() - 24 * 3600e3;
  while (history.length && history[0].t < cutoff) history.shift();
}
setTimeout(sample, 4000).unref();
setInterval(sample, 60e3).unref();
setInterval(() => { try { fs.writeFileSync(STATS_FILE, JSON.stringify(history)); } catch {} }, 5 * 60e3).unref();
function serverStats() {
  const mem = { total: os.totalmem(), used: os.totalmem() - os.freemem() };
  let disk = null;
  try { const s = fs.statfsSync(DATA); disk = { total: s.blocks * s.bsize, used: (s.blocks - s.bavail) * s.bsize }; } catch {}
  return { cpu: cpuPct, cores: os.cpus().length, load: os.loadavg()[0], mem, disk, uptime: os.uptime() };
}

// ---------- visitor logs (one file per site, rotated at 5 MB) ----------
function logFile(slug) { return path.join(LOG_DIR, slug + '.log'); }
function writeVisit(slug, entry) {
  const f = logFile(slug);
  try { if (fs.statSync(f).size > LOG_MAX_BYTES) renameRetry(f, f + '.1'); } catch {}
  fs.appendFile(f, JSON.stringify(entry) + '\n', () => {});
}
function readVisits(slug, max = 3000) {
  const f = logFile(slug);
  let text = '';
  try {
    const size = fs.statSync(f).size, len = Math.min(size, 1048576);
    const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return []; }
  return text.split('\n').filter(Boolean).slice(-max).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
}

// ---------- domain + SSL checks ----------
function certInfo(host) {
  return new Promise(resolve => {
    const sock = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false, timeout: 5000 }, () => {
      const c = sock.getPeerCertificate();
      resolve(c && c.valid_to ? { ok: sock.authorized, issuer: (c.issuer && (c.issuer.O || c.issuer.CN)) || '', expires: new Date(c.valid_to).toISOString() } : { ok: false, error: 'No certificate' });
      sock.end();
    });
    sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, error: 'No answer on port 443' }); });
    sock.on('error', e => resolve({ ok: false, error: e.code || e.message }));
  });
}
async function domainCheck(d) {
  let ips = [];
  try { ips = await dns.resolve4(d); } catch {}
  const ssl = ips.length ? await certInfo(d) : { ok: false, error: 'Domain not pointing anywhere yet' };
  return { domain: d, ips, dnsOk: ips.length > 0 && (!SERVER_IP || ips.includes(SERVER_IP)), ssl };
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1048576 } });
const uploadMany = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1048576, files: 50000, fieldSize: 64 * 1048576 } });

function hostOf(req) { return String(req.headers.host || '').toLowerCase().replace(/:\d+$/, ''); }
const isPanel = h => h === PANEL_HOST || h === 'localhost' || h === '127.0.0.1';

// Client websites
app.use((req, res, next) => {
  const host = hostOf(req);
  if (isPanel(host)) return next();
  const site = hostMap().get(host);
  if (!site) return res.status(404).type('html').send(`<h1>Site not found</h1><p>${V.esc(host)} is not set up on this server.</p>`);
  const start = Date.now();
  res.on('finish', () => writeVisit(site.slug, { t: new Date().toISOString(), ip: req.ip, m: req.method, h: host, p: req.originalUrl.slice(0, 500), s: res.statusCode, b: Number(res.getHeader('content-length')) || 0, ms: Date.now() - start, ua: String(req.headers['user-agent'] || '').slice(0, 200) }));
  if (site.stopped) return res.status(503).type('html').send('<h1>Site paused</h1><p>This website is temporarily offline.</p>');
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
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: 0 })); // always check for a newer version after an update
app.use(express.urlencoded({ extended: false, limit: '10mb' }));

// Block form posts coming from other websites.
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const origin = req.headers.origin;
  if (origin && origin !== 'null') { try { if (new URL(origin).host.replace(/:\d+$/, '') !== hostOf(req)) return res.status(403).send('Bad origin'); } catch { return res.status(403).end(); } }
  next();
});

const setSession = (req, res, days) => res.setHeader('Set-Cookie', `sess=${makeToken(days || 1)}; HttpOnly; Path=/; SameSite=Lax${days ? '; Max-Age=' + days * 86400 : ''}${req.secure ? '; Secure' : ''}`);

app.get('/login', (req, res) => {
  if (validToken(getCookie(req, 'sess'))) return res.redirect('/');
  res.send(V.login({ error: req.query.e, user: req.query.u, setup: !passwordSet() }));
});
app.post('/login', async (req, res) => {
  const ip = req.ip, user = String(req.body.user || '');
  const wait = lockedFor(ip);
  if (wait) return res.send(V.login({ error: `Too many wrong tries. Try again in ${wait} minute${wait > 1 ? 's' : ''}.`, user }));
  if (safeEq(user, ADMIN_USER) && checkPassword(req.body.pass || '')) {
    fails.delete(ip);
    setSession(req, res, req.body.remember ? 30 : 0);
    addActivity('auth', null, `Signed in from ${ip}`);
    return res.redirect('/');
  }
  await new Promise(r => setTimeout(r, 800));
  const left = noteFail(ip);
  res.send(V.login({ user, error: !passwordSet() ? 'No password set yet. Add ADMIN_PASSWORD in Coolify.' : left > 0 ? `Wrong username or password. ${left} tr${left > 1 ? 'ies' : 'y'} left.` : 'Too many wrong tries. Locked for 15 minutes.' }));
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie', 'sess=; Path=/; Max-Age=0'); res.redirect('/login'); });

app.use((req, res, next) => validToken(getCookie(req, 'sess')) ? next() : (req.path.startsWith('/api/') ? res.status(401).json({ error: 'login' }) : res.redirect('/login')));

// Flash message via query string (?ok= / ?err=)
const go = (res, url, ok, err) => res.redirect(url + (url.includes('?') ? '&' : '?') + (ok ? 'ok=' + encodeURIComponent(ok) : 'err=' + encodeURIComponent(err)));
const ctx = (req, active) => ({ active, user: ADMIN_USER, ok: req.query.ok, err: req.query.err });
const siteOr404 = (req, res) => { const db = loadDb(); const site = findSite(db, req.params.slug); if (!site) { go(res, '/sites', null, 'Site not found.'); return [db, null]; } return [db, site]; };

// Dashboard
app.get('/', (req, res) => {
  const db = loadDb();
  const sites = db.sites.map(s => ({ ...s, status: siteStatus(s) }));
  res.send(V.dashboard(ctx(req, 'dashboard'), { sites, stats: serverStats(), history, activity: db.activity.filter(a => a.type !== 'auth').slice(0, 6) }));
});
app.get('/api/stats', (req, res) => res.json({ ...serverStats(), last: history[history.length - 1] || null }));

// Activity
app.get('/activity', (req, res) => {
  const db = loadDb();
  const { type = '', site = '', q = '' } = req.query;
  const list = db.activity.filter(a => (!type || a.type === type) && (!site || a.slug === site) && (!q || a.text.toLowerCase().includes(String(q).toLowerCase())));
  res.send(V.activity(ctx(req, 'activity'), { list, sites: db.sites, type, site, q }));
});

// Sites
app.get('/sites', (req, res) => {
  const db = loadDb();
  const { status = '', q = '' } = req.query;
  const sites = db.sites.map(s => ({ ...s, status: siteStatus(s) }))
    .filter(s => (!status || s.status === status) && (!q || (s.name + ' ' + siteDomains(s).join(' ')).toLowerCase().includes(String(q).toLowerCase())));
  res.send(V.sites(ctx(req, 'sites'), { sites, status, q, base: BASE_DOMAIN, domainsOf: siteDomains }));
});
app.get('/sites/new', (req, res) => res.send(V.newSite(ctx(req, 'sites'), { base: BASE_DOMAIN })));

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
  const fail = msg => go(res, '/sites/new', null, msg);
  if (!DOMAIN_RE.test(domain)) return fail('Please type a domain, like clientsite.com or clientname.' + BASE_DOMAIN);
  let slug, domains = [];
  const sub = domain.endsWith('.' + BASE_DOMAIN) ? domain.slice(0, -BASE_DOMAIN.length - 1) : null;
  if (sub && !sub.includes('.')) slug = sub;
  else {
    const bare = domain.replace(/^www\./, '');
    slug = bare.split('.')[0].replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'site';
    domains = [bare];
    if (bare.split('.').length === 2) domains.push('www.' + bare);
  }
  if (!SLUG_RE.test(slug)) return fail('That domain name has unusual characters.');
  const reserved = [PANEL_HOST.split('.')[0], 'www', 'epanel'];
  let base = slug, i = 2;
  while (findSite(db, slug) || reserved.includes(slug)) {
    if (sub && !domains.length) return fail(`${domain} is already taken.`);
    slug = `${base}-${i++}`;
  }
  try { domains = cleanDomains(domains.join('\n'), db, slug); } catch (e) { return fail(e.message); }
  const site = { slug, name: String(req.body.name || '').trim().slice(0, 60) || domain, domains, spa: !!req.body.spa, created: new Date().toISOString(), deploys: [] };
  db.sites.unshift(site); logActivity(db, 'site', slug, `Site ${site.name} added`); saveDb(db); writeTraefikSite(site);
  go(res, `/sites/${slug}`, `${site.name} added. Now upload its files.`);
});

app.get('/sites/:slug', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const dir = path.join(SITES_DIR, site.slug);
  res.send(V.siteDetail(ctx(req, 'sites'), {
    site, status: siteStatus(site), domains: siteDomains(site), base: BASE_DOMAIN,
    hasPrev: fs.existsSync(path.join(dir, 'previous')), folder: path.join(dir, 'current'),
    activity: db.activity.filter(a => a.slug === site.slug).slice(0, 10), maxMb: MAX_UPLOAD_MB,
  }));
});

app.post('/sites/:slug/settings', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const url = `/sites/${site.slug}`;
  try { site.domains = cleanDomains(req.body.domains, db, site.slug); } catch (e) { return go(res, url, null, e.message); }
  site.name = String(req.body.name || '').trim().slice(0, 60) || site.slug;
  site.spa = !!req.body.spa;
  logActivity(db, 'site', site.slug, `Settings saved for ${site.name}`); saveDb(db); writeTraefikSite(site);
  go(res, url, 'Saved.');
});

app.post('/sites/:slug/power', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const action = req.body.action;
  if (action === 'stop') site.stopped = true;
  else if (action === 'start') site.stopped = false;
  else if (action === 'restart') { site.stopped = false; writeTraefikSite(site); }
  else return go(res, `/sites/${site.slug}`, null, 'Unknown action.');
  const word = { stop: 'stopped', start: 'started', restart: 'restarted' }[action];
  logActivity(db, 'site', site.slug, `${site.name} ${word}`); saveDb(db);
  go(res, req.body.back || `/sites/${site.slug}`, `${site.name} ${word}.`);
});

const wantsJson = req => String(req.headers.accept || '').includes('application/json');
function reply(req, res, site, ok, msg) {
  if (wantsJson(req)) return res.json({ ok, msg });
  go(res, `/sites/${site ? site.slug : ''}`, ok ? msg : null, ok ? null : msg);
}
function finishUpload(req, res, site, db, kind, run) {
  const started = Date.now();
  try {
    const r = run();
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    Object.assign(site, { lastDeploy: new Date().toISOString(), files: r.files, bytes: r.bytes, lastDeploySecs: Number(secs) });
    site.deploys = [{ t: site.lastDeploy, kind, files: r.files, bytes: r.bytes, secs: Number(secs), ok: true }, ...(site.deploys || [])].slice(0, 20);
    logActivity(db, 'deploy', site.slug, `Deployed ${site.name}: ${r.files} files, ${fmtBytes(r.bytes)} (${kind}, ${secs}s)`);
    saveDb(db);
    reply(req, res, site, true, `${site.name || site.slug} is live. All ${r.files} files checked (${fmtBytes(r.bytes)}) in ${secs}s.${r.hasIndex ? '' : ' Warning: no index.html found at the top.'}`);
  } catch (e) {
    site.deploys = [{ t: new Date().toISOString(), kind, ok: false, error: e.message }, ...(site.deploys || [])].slice(0, 20);
    logActivity(db, 'deploy', site.slug, `Deploy failed for ${site.name}: ${e.message}`); saveDb(db);
    reply(req, res, site, false, 'Upload not applied: ' + e.message);
  }
}
app.post('/sites/:slug/upload', (req, res) => {
  upload.single('zip')(req, res, err => {
    const tmp = req.file && req.file.path;
    const done = () => { if (tmp) fs.rmSync(tmp, { force: true }); };
    const db = loadDb(); const site = findSite(db, req.params.slug);
    if (err) { done(); return reply(req, res, site, false, err.code === 'LIMIT_FILE_SIZE' ? `ZIP is bigger than ${MAX_UPLOAD_MB} MB.` : 'Upload failed: ' + err.message); }
    if (!site) { done(); return reply(req, res, null, false, 'Site not found.'); }
    if (!tmp) return reply(req, res, site, false, 'Please choose a ZIP file.');
    finishUpload(req, res, site, db, 'zip', () => deployZip(site.slug, tmp));
    done();
  });
});
app.post('/sites/:slug/upload-files', (req, res) => {
  uploadMany.array('files')(req, res, err => {
    const files = req.files || [];
    const done = () => files.forEach(f => fs.rmSync(f.path, { force: true }));
    const db = loadDb(); const site = findSite(db, req.params.slug);
    if (err) { done(); return reply(req, res, site, false, 'Upload failed: ' + err.message); }
    if (!site) { done(); return reply(req, res, null, false, 'Site not found.'); }
    let manifest; try { manifest = JSON.parse(req.body.manifest || '[]'); } catch { manifest = null; }
    finishUpload(req, res, site, db, 'folder', () => deployFiles(site.slug, files, manifest));
    done();
  });
});

app.post('/sites/:slug/rollback', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const dir = path.join(SITES_DIR, site.slug), cur = path.join(dir, 'current'), prev = path.join(dir, 'previous'), swap = path.join(dir, '.swap');
  if (!fs.existsSync(prev)) return go(res, `/sites/${site.slug}`, null, 'No previous upload to go back to.');
  fs.rmSync(swap, { recursive: true, force: true });
  if (fs.existsSync(cur)) renameRetry(cur, swap);
  renameRetry(prev, cur);
  if (fs.existsSync(swap)) renameRetry(swap, prev);
  const c = countFiles(cur); Object.assign(site, { lastDeploy: new Date().toISOString(), files: c.n, bytes: c.bytes });
  logActivity(db, 'deploy', site.slug, `${site.name} rolled back to the previous upload`); saveDb(db);
  go(res, `/sites/${site.slug}`, `${site.name} is back to the previous upload.`);
});

// Download a ZIP of the live files (made on the fly, nothing is stored).
app.get('/sites/:slug/backup', (req, res) => {
  const [, site] = siteOr404(req, res); if (!site) return;
  const cur = path.join(SITES_DIR, site.slug, 'current');
  if (!fs.existsSync(cur)) return go(res, `/sites/${site.slug}`, null, 'Nothing to download yet.');
  const zip = new AdmZip(); zip.addLocalFolder(cur);
  res.attachment(`${site.slug}-${new Date().toISOString().slice(0, 10)}.zip`).send(zip.toBuffer());
});

app.post('/sites/:slug/delete', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  if (req.body.confirm !== site.slug) return go(res, `/sites/${site.slug}`, null, `Type ${site.slug} to confirm deleting.`);
  db.sites = db.sites.filter(s => s.slug !== site.slug);
  logActivity(db, 'site', site.slug, `Site ${site.name} deleted`); saveDb(db);
  removeTraefikSite(site.slug);
  fs.rmSync(path.join(SITES_DIR, site.slug), { recursive: true, force: true });
  fs.rmSync(logFile(site.slug), { force: true }); fs.rmSync(logFile(site.slug) + '.1', { force: true });
  go(res, '/sites', `Deleted ${site.name}.`);
});

// ---------- file manager ----------
const TEXT_EXT = /\.(html?|css|js|mjs|json|txt|md|xml|svg|htaccess|webmanifest|csv|yml|yaml|ts|map|ini|conf|php|env)$/i;
const MAX_EDIT = 2 * 1048576;
function fmRoot(slug) { return path.join(SITES_DIR, slug, 'current'); }
// Resolve a path inside the site's live folder, or throw.
function fmPath(slug, rel) {
  const root = fmRoot(slug);
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('That path is outside the site folder.');
  return { root, full, rel: path.relative(root, full).replace(/\\/g, '/') };
}
const parentOf = rel => rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
const fmUrl = (slug, dir, extra = '') => `/sites/${slug}/files?dir=${encodeURIComponent(dir || '')}${extra}`;
const okName = n => n && !/[\\/]/.test(n) && n !== '.' && n !== '..' && n.length <= 200;
function refreshCounts(db, site) { try { const c = countFiles(fmRoot(site.slug)); site.files = c.n; site.bytes = c.bytes; } catch {} }

app.get('/sites/:slug/files', (req, res) => {
  const [, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.query.dir); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  fs.mkdirSync(p.root, { recursive: true });
  let items = [];
  try {
    items = fs.readdirSync(p.full, { withFileTypes: true }).map(e => {
      const st = fs.statSync(path.join(p.full, e.name));
      return { name: e.name, dir: e.isDirectory(), size: st.size, mtime: st.mtime, text: TEXT_EXT.test(e.name) || !path.extname(e.name) };
    }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  } catch { return go(res, fmUrl(site.slug, ''), null, 'Folder not found.'); }
  const q = String(req.query.q || '').toLowerCase();
  if (q) items = items.filter(i => i.name.toLowerCase().includes(q));
  res.send(V.files(ctx(req, 'sites'), { site, dir: p.rel, items, q, parentOf }));
});

app.get('/sites/:slug/files/edit', (req, res) => {
  const [, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.query.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  let st; try { st = fs.statSync(p.full); } catch { return go(res, fmUrl(site.slug, parentOf(p.rel)), null, 'File not found.'); }
  if (st.size > MAX_EDIT) return go(res, fmUrl(site.slug, parentOf(p.rel)), null, 'File is too big to edit here. Download it instead.');
  const history = fileHistory(site.slug, p.rel);
  res.send(V.editFile(ctx(req, 'sites'), { site, rel: p.rel, content: fs.readFileSync(p.full, 'utf8'), mtime: st.mtimeMs, history, parentOf }));
});

// Old copies of edited files live outside the live folder so they're never served.
function historyDir(slug) { return path.join(SITES_DIR, slug, 'file-history'); }
function historyKey(rel) { return rel.replace(/[\\/]/g, '__'); }
function fileHistory(slug, rel) {
  const dir = historyDir(slug), key = historyKey(rel);
  try { return fs.readdirSync(dir).filter(f => f.startsWith(key + '.~')).map(f => ({ id: f, t: Number(f.slice(key.length + 2)) })).sort((a, b) => b.t - a.t); } catch { return []; }
}
function keepOldCopy(slug, rel, full) {
  if (!fs.existsSync(full)) return;
  const dir = historyDir(slug); fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(full, path.join(dir, `${historyKey(rel)}.~${Date.now()}`));
  for (const old of fileHistory(slug, rel).slice(FILE_HISTORY_KEEP)) fs.rmSync(path.join(dir, old.id), { force: true });
}

app.post('/sites/:slug/files/save', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.body.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  const editUrl = `/sites/${site.slug}/files/edit?path=${encodeURIComponent(p.rel)}`;
  try {
    const st = fs.statSync(p.full);
    if (req.body.mtime && Math.abs(st.mtimeMs - Number(req.body.mtime)) > 1) return go(res, editUrl, null, 'This file changed since you opened it (maybe a new upload). Reload and try again.');
  } catch {}
  keepOldCopy(site.slug, p.rel, p.full);
  fs.writeFileSync(p.full, String(req.body.content || '').replace(/\r\n/g, '\n'));
  refreshCounts(db, site); logActivity(db, 'files', site.slug, `Edited ${p.rel}`); saveDb(db);
  go(res, editUrl, 'Saved. The site is updated.');
});

app.post('/sites/:slug/files/restore', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.body.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  const h = fileHistory(site.slug, p.rel).find(x => x.id === req.body.id);
  const editUrl = `/sites/${site.slug}/files/edit?path=${encodeURIComponent(p.rel)}`;
  if (!h) return go(res, editUrl, null, 'That old copy is gone.');
  keepOldCopy(site.slug, p.rel, p.full);
  fs.copyFileSync(path.join(historyDir(site.slug), h.id), p.full);
  logActivity(db, 'files', site.slug, `Restored ${p.rel} to the copy from ${new Date(h.t).toLocaleString()}`); saveDb(db);
  go(res, editUrl, 'Old copy restored.');
});

app.get('/sites/:slug/files/download', (req, res) => {
  const [, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.query.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  if (!fs.existsSync(p.full) || fs.statSync(p.full).isDirectory()) return go(res, fmUrl(site.slug, parentOf(p.rel)), null, 'File not found.');
  res.download(p.full, path.basename(p.full), { dotfiles: 'allow' });
});

app.post('/sites/:slug/files/new', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const name = String(req.body.name || '').trim();
  let p; try { p = fmPath(site.slug, req.body.dir); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  const back = fmUrl(site.slug, p.rel);
  if (!okName(name)) return go(res, back, null, 'Please type a simple name, without slashes.');
  const target = path.join(p.full, name);
  if (fs.existsSync(target)) return go(res, back, null, `${name} already exists.`);
  if (req.body.kind === 'folder') fs.mkdirSync(target, { recursive: true });
  else fs.writeFileSync(target, '');
  logActivity(db, 'files', site.slug, `Created ${req.body.kind === 'folder' ? 'folder' : 'file'} ${(p.rel ? p.rel + '/' : '') + name}`); refreshCounts(db, site); saveDb(db);
  go(res, back, `Created ${name}.`);
});

app.post('/sites/:slug/files/rename', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  const name = String(req.body.name || '').trim();
  let p; try { p = fmPath(site.slug, req.body.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  const back = fmUrl(site.slug, parentOf(p.rel));
  if (!p.rel) return go(res, back, null, 'Pick a file first.');
  if (!okName(name)) return go(res, back, null, 'Please type a simple name, without slashes.');
  const target = path.join(path.dirname(p.full), name);
  if (fs.existsSync(target)) return go(res, back, null, `${name} already exists.`);
  renameRetry(p.full, target);
  logActivity(db, 'files', site.slug, `Renamed ${p.rel} to ${name}`); saveDb(db);
  go(res, back, `Renamed to ${name}.`);
});

app.post('/sites/:slug/files/delete', (req, res) => {
  const [db, site] = siteOr404(req, res); if (!site) return;
  let p; try { p = fmPath(site.slug, req.body.path); } catch (e) { return go(res, fmUrl(site.slug, ''), null, e.message); }
  const back = fmUrl(site.slug, parentOf(p.rel));
  if (!p.rel) return go(res, back, null, "The main folder can't be deleted here.");
  fs.rmSync(p.full, { recursive: true, force: true });
  refreshCounts(db, site); logActivity(db, 'files', site.slug, `Deleted ${p.rel}`); saveDb(db);
  go(res, back, `Deleted ${p.rel}.`);
});

// Upload single files into the current folder; a .zip can be unpacked on the spot.
app.post('/sites/:slug/files/upload', (req, res) => {
  uploadMany.array('files')(req, res, err => {
    const files = req.files || [];
    const done = () => files.forEach(f => fs.rmSync(f.path, { force: true }));
    const db = loadDb(); const site = findSite(db, req.params.slug);
    const answer = (ok, msg) => { done(); res.json({ ok, msg }); };
    if (err) return answer(false, 'Upload failed: ' + err.message);
    if (!site) return answer(false, 'Site not found.');
    let p; try { p = fmPath(site.slug, req.body.dir); } catch (e) { return answer(false, e.message); }
    try {
      fs.mkdirSync(p.full, { recursive: true });
      const unzip = req.body.unzip === '1';
      let count = 0;
      for (const f of files) {
        const name = path.basename(Buffer.from(f.originalname, 'latin1').toString('utf8'));
        if (!okName(name)) continue;
        if (unzip && /\.zip$/i.test(name)) {
          const zip = new AdmZip(f.path);
          for (const e of zip.getEntries()) {
            const n = e.entryName.replace(/\\/g, '/');
            if (e.isDirectory || JUNK(n)) continue;
            const target = safeTarget(p.full, n);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, e.getData()); count++;
          }
        } else {
          const target = safeTarget(p.full, name);
          if (fs.existsSync(target) && TEXT_EXT.test(name)) keepOldCopy(site.slug, path.relative(p.root, target).replace(/\\/g, '/'), target);
          fs.copyFileSync(f.path, target); count++;
        }
      }
      refreshCounts(db, site);
      logActivity(db, 'files', site.slug, `Uploaded ${count} file${count === 1 ? '' : 's'} to /${p.rel}`); saveDb(db);
      answer(true, `Uploaded ${count} file${count === 1 ? '' : 's'}.`);
    } catch (e) { answer(false, 'Upload failed: ' + e.message); }
  });
});

// ---------- domains & SSL ----------
app.get('/domains', (req, res) => {
  const db = loadDb();
  const rows = db.sites.flatMap(s => siteDomains(s).map(d => ({ domain: d, site: s })));
  res.send(V.domains(ctx(req, 'domains'), { rows, serverIp: SERVER_IP, base: BASE_DOMAIN }));
});
app.get('/api/domain-check', async (req, res) => {
  const d = String(req.query.d || '').toLowerCase();
  if (!hostMap().has(d)) return res.status(404).json({ error: 'unknown domain' });
  res.json(await domainCheck(d));
});

// ---------- logs ----------
app.get('/logs', (req, res) => {
  const db = loadDb();
  const slug = req.query.site || (db.sites[0] && db.sites[0].slug) || '';
  const kind = req.query.kind || 'all', q = String(req.query.q || '').toLowerCase();
  let rows = slug ? readVisits(slug) : [];
  if (kind === 'errors') rows = rows.filter(r => r.s >= 400);
  if (q) rows = rows.filter(r => (r.p + ' ' + r.ip + ' ' + r.s + ' ' + r.ua).toLowerCase().includes(q));
  res.send(V.logs(ctx(req, 'logs'), { sites: db.sites, slug, kind, q, rows: rows.slice(0, 500) }));
});

// ---------- account ----------
app.get('/account', (req, res) => res.send(V.account(ctx(req, 'account'), { changed: loadAuth().changed })));
app.post('/account/password', (req, res) => {
  const { current, next, next2 } = req.body;
  if (!checkPassword(current || '')) return go(res, '/account', null, 'Your current password is wrong.');
  if (!next || next.length < 10) return go(res, '/account', null, 'The new password needs at least 10 characters.');
  if (next !== next2) return go(res, '/account', null, "The two new passwords don't match.");
  setPassword(next);
  setSession(req, res, 0); // old logins everywhere else stop working
  addActivity('auth', null, 'Password changed');
  go(res, '/account', 'Password changed. Other devices are signed out.');
});

app.use((err, req, res, next) => { console.error(err); res.status(500).send(V.layout(ctx(req, ''), 'Error', `<div class="msg err">Something went wrong: ${V.esc(err.message)}</div>`)); });

if (!passwordSet()) console.warn('WARNING: ADMIN_PASSWORD is not set. Login is disabled until you set it.');
writeTraefikBase();
for (const s of loadDb().sites) writeTraefikSite(s);
app.listen(PORT, () => console.log(`Erpli Hosting Panel on :${PORT} (panel: ${PANEL_HOST})`));
