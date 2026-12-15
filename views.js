// HTML for every panel page. Plain template strings, no build step.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const u = encodeURIComponent;
function fmtBytes(b) {
  b = Number(b) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(1) + ' GB';
}
// Times are printed as ISO and turned into local time + "2 hours ago" in the browser.
const when = iso => iso ? `<time datetime="${esc(iso)}">${esc(String(iso).slice(0, 16).replace('T', ' '))}</time>` : '—';

const ICONS = {
  dashboard: 'M3 3h8v8H3z M13 3h8v5h-8z M13 10h8v11h-8z M3 13h8v8H3z',
  sites: 'M3 5h18v14H3z M3 9h18 M7 7h.01 M10 7h.01',
  domains: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M2 12h20 M12 2a15 15 0 0 1 0 20 M12 2a15 15 0 0 0 0 20',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  logs: 'M6 3h9l4 4v14H6z M9 11h7 M9 15h7',
  account: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1',
  logout: 'M15 4h4v16h-4 M10 8l-4 4 4 4 M6 12h10',
  moon: 'M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  file: 'M6 3h8l4 4v14H6z M14 3v4h4',
  external: 'M14 4h6v6 M20 4l-9 9 M18 14v6H4V6h6',
};
const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[n]}"/></svg>`;

const NAV = [
  ['dashboard', '/', 'Dashboard'],
  ['sites', '/sites', 'Sites'],
  ['domains', '/domains', 'Domains & SSL'],
  ['activity', '/activity', 'Activity'],
  ['logs', '/logs', 'Logs'],
];

const logo = light => `<div class="logo${light ? ' light' : ''}">ERPLI<span>.</span> <small>Hosting</small></div>`;

function head(title) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Erpli Hosting</title><link rel="stylesheet" href="/static/panel.css">
<script>try{if(localStorage.theme==='dark'||(!localStorage.theme&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}</script></head>`;
}

function flash(c) {
  return (c.ok ? `<div class="msg ok" role="status">${esc(c.ok)}</div>` : '') + (c.err ? `<div class="msg err" role="alert">${esc(c.err)}</div>` : '');
}

function layout(c, title, body) {
  const nav = NAV.map(([id, href, label]) => `<a class="nav-item${c.active === id ? ' active' : ''}" href="${href}">${icon(id)}${label}</a>`).join('');
  return `${head(title)}<body><div class="app">
<header class="mobile-bar"><button type="button" class="icon-btn" data-drawer aria-label="Open menu">${icon('menu')}</button>${logo(true)}</header>
<div class="nav-backdrop" data-drawer></div>
<aside class="sidebar">${logo(true)}<div class="side-label">Main</div><nav>${nav}</nav>
<div class="side-bottom"><button type="button" class="nav-item" data-theme>${icon('moon')}Dark mode</button>
<a class="nav-item${c.active === 'account' ? ' active' : ''}" href="/account">${icon('account')}Account</a></div>
<div class="side-user"><div class="avatar">${esc((c.user || 'A')[0].toUpperCase())}</div><div class="side-user-text"><div class="side-email">${esc(c.user)}</div><div class="side-role">Admin</div></div>
<a class="icon-btn" href="/logout" title="Log out" aria-label="Log out">${icon('logout')}</a></div></aside>
<main class="content"><div class="page">${flash(c)}${body}</div></main></div>
<script src="/static/panel.js"></script></body></html>`;
}

const pageHead = (eyebrow, title, actions = '') => `<div class="page-head"><div><p class="eyebrow">${esc(eyebrow)}</p><h1>${title}</h1></div>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
const statusPill = s => `<span class="pill ${s}">${{ live: 'Live', stopped: 'Stopped', empty: 'No files yet' }[s] || esc(s)}</span>`;

// ---------- login ----------
function login({ error, user, setup }) {
  return `${head('Log in')}<body><main class="auth"><div class="auth-card">${logo(false)}
<form class="auth-step" method="post" action="/login">
<h1>Welcome back</h1><p class="muted">Sign in to manage your websites.</p>
${setup ? '<div class="msg err">No password is set yet. Add <code>ADMIN_PASSWORD</code> in Coolify and redeploy.</div>' : ''}
<label>Username<input name="user" required autocomplete="username" autofocus value="${esc(user || '')}"></label>
<label>Password<span class="pw-wrap"><input type="password" name="pass" required autocomplete="current-password">
<button type="button" class="pw-eye" aria-label="Show password" data-eye>👁</button></span></label>
<label class="check"><input type="checkbox" name="remember" value="1"> Keep me signed in for 30 days</label>
<button class="btn primary block">Sign in</button></form>
<p class="auth-error" role="alert">${esc(error || '')}</p></div>
<p class="auth-foot">5 wrong tries locks sign-in for 15 minutes.</p></main><script src="/static/panel.js"></script></body></html>`;
}

// ---------- dashboard ----------
// A day-long line chart; panel.js draws it from data-key and keeps it moving.
function monitor(id, label, pct, sub) {
  const p = Math.round(pct || 0);
  return `<div class="monitor" data-monitor="${id}"><div class="mon-head"><div><div class="stat-label">${label}</div>
<div class="mon-now"><span data-stat="${id}">${p}%</span><span class="pulse"></span></div><div class="stat-sub" data-sub="${id}">${sub}</div></div>
<div class="mon-range muted small"><span data-avg="${id}">avg —</span><span data-peak="${id}">peak —</span></div></div>
<div class="mon-chart" data-chart="${id}"></div></div>`;
}
const FEED_ICON = { deploy: '↑', files: '✎', site: '●', auth: '🔑' };
function activityList(list, showSite = true) {
  if (!list.length) return '<p class="muted pad">Nothing yet.</p>';
  return `<ul class="feed">${list.map(a => `<li><span class="feed-ic ${a.type}">${FEED_ICON[a.type] || '•'}</span>
<div class="feed-text">${esc(a.text)}${showSite && a.slug ? ` <a class="muted small" href="/sites/${u(a.slug)}">${esc(a.slug)}</a>` : ''}</div>
<span class="muted small nowrap">${when(a.t)}</span></li>`).join('')}</ul>`;
}
function dashboard(c, { sites, stats, history, activity }) {
  const n = s => sites.filter(x => x.status === s).length;
  const disk = stats.disk ? stats.disk.used / stats.disk.total * 100 : 0;
  const recent = [...sites].filter(s => s.lastDeploy).sort((a, b) => b.lastDeploy.localeCompare(a.lastDeploy)).slice(0, 5);
  return layout(c, 'Dashboard', `${pageHead('Overview', 'Dashboard', '<a class="btn primary" href="/sites/new">+ Add site</a>')}
<div class="stats">
<a class="stat accent" href="/sites"><div class="stat-label">Sites</div><div class="stat-value">${sites.length}</div></a>
<a class="stat" href="/sites?status=live"><div class="stat-label">Live</div><div class="stat-value good">${n('live')}</div></a>
<a class="stat" href="/sites?status=stopped"><div class="stat-label">Stopped</div><div class="stat-value">${n('stopped')}</div></a>
<a class="stat" href="/sites?status=empty"><div class="stat-label">No files yet</div><div class="stat-value">${n('empty')}</div></a>
</div>
<section class="panel monitors"><div class="panel-head"><h2>Server health · last 24 hours</h2><span class="muted small">Up <span data-uptime="${stats.uptime}"></span> · live</span></div>
${monitor('cpu', 'CPU', stats.cpu, `${stats.cores} cores`)}
${monitor('mem', 'Memory', stats.mem.used / stats.mem.total * 100, `${fmtBytes(stats.mem.used)} of ${fmtBytes(stats.mem.total)}`)}
${monitor('disk', 'Disk', disk, stats.disk ? `${fmtBytes(stats.disk.used)} of ${fmtBytes(stats.disk.total)}` : 'Unknown')}
<script type="application/json" id="history">${JSON.stringify(history).replace(/</g, '\\u003c')}</script></section>
<div class="grid2">
<section class="panel"><div class="panel-head"><h2>Last deploys</h2><a href="/sites" class="btn small ghost">View all</a></div>
<div class="table-wrap"><table><thead><tr><th>Site</th><th>When</th><th class="right">Files</th><th class="right">Took</th></tr></thead><tbody>
${recent.map(s => `<tr><td><a href="/sites/${u(s.slug)}"><b>${esc(s.name)}</b></a></td><td>${when(s.lastDeploy)}</td><td class="right">${s.files || 0} · ${fmtBytes(s.bytes)}</td><td class="right">${s.lastDeploySecs != null ? s.lastDeploySecs + 's' : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No deploys yet.</td></tr>'}
</tbody></table></div></section>
<section class="panel"><div class="panel-head"><h2>Recent activity</h2><a href="/activity" class="btn small ghost">View all</a></div>${activityList(activity)}</section>
</div>`);
}

// ---------- activity ----------
function activity(c, { list, sites, type, site, q }) {
  const opt = (v, l, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`;
  return layout(c, 'Activity', `${pageHead('History', 'Activity')}
<form class="filters" method="get">
<select name="type" onchange="this.form.submit()">${opt('', 'Everything', type)}${opt('deploy', 'Deploys', type)}${opt('files', 'File changes & uploads', type)}${opt('site', 'Site changes', type)}${opt('auth', 'Sign-ins', type)}</select>
<select name="site" onchange="this.form.submit()">${opt('', 'All sites', site)}${sites.map(s => opt(s.slug, s.name, site)).join('')}</select>
<input name="q" value="${esc(q)}" placeholder="Search…"><button class="btn ghost">Filter</button></form>
<section class="panel">${activityList(list.slice(0, 300))}</section>`);
}

// ---------- sites ----------
function sites(c, { sites, status, q, domainsOf }) {
  const tab = (v, l) => `<a class="tab${status === v ? ' active' : ''}" href="/sites?status=${v}${q ? '&q=' + u(q) : ''}">${l}</a>`;
  return layout(c, 'Sites', `${pageHead('Projects', 'Sites', '<a class="btn primary" href="/sites/new">+ Add site</a>')}
<section class="panel"><div class="panel-head"><div class="tabs">${tab('', 'All')}${tab('live', 'Live')}${tab('stopped', 'Stopped')}${tab('empty', 'No files')}</div>
<form method="get"><input type="hidden" name="status" value="${esc(status)}"><input name="q" value="${esc(q)}" placeholder="Search name or domain…"></form></div>
<div class="table-wrap"><table><thead><tr><th>Site</th><th>Domains</th><th>Status</th><th>Last deploy</th><th class="right">Size</th></tr></thead><tbody>
${sites.map(s => { const d = domainsOf(s); return `<tr class="click" data-href="/sites/${u(s.slug)}"><td><a href="/sites/${u(s.slug)}"><b>${esc(s.name)}</b></a>${s.spa ? ' <span class="pill tag">SPA</span>' : ''}</td>
<td class="doms">${d.slice(0, 2).map(x => `<a href="https://${esc(x)}" target="_blank" rel="noopener">${esc(x)}</a>`).join('<br>')}${d.length > 2 ? `<br><span class="muted small">+${d.length - 2} more</span>` : ''}</td>
<td>${statusPill(s.status)}</td><td>${when(s.lastDeploy)}</td><td class="right">${s.files ? `${s.files} files · ${fmtBytes(s.bytes)}` : '—'}</td></tr>`; }).join('') || '<tr><td colspan="5" class="empty">No sites here. <a href="/sites/new">Add one</a>.</td></tr>'}
</tbody></table></div></section>`);
}

function newSite(c, { base }) {
  return layout(c, 'Add site', `${pageHead('Sites', 'Add a site')}
<section class="card narrow"><form method="post" action="/sites" class="form">
<label>Domain<input name="domain" required placeholder="clientsite.com  or  clientname.${esc(base)}" autofocus></label>
<label>Site name (optional)<input name="name" placeholder="Client Name"></label>
<label class="check"><input type="checkbox" name="spa"> Single Page App (React or Vue: unknown links open index.html)</label>
<div><button class="btn primary">Add site</button> <a class="btn link" href="/sites">Cancel</a></div></form>
<div class="hint"><b>DNS for a client domain:</b> in the client's DNS add an <b>A record</b> for <code>@</code> and <code>www</code> pointing to your server IP. <code>www.</code> is added for you. The test link <code>name.${esc(base)}</code> works right away.</div></section>`);
}

function siteDetail(c, { site, status, domains, hasPrev, folder, activity, maxMb }) {
  const s = site, url = `/sites/${u(s.slug)}`;
  const power = status === 'stopped'
    ? `<form method="post" action="${url}/power"><input type="hidden" name="action" value="start"><button class="btn primary">Start</button></form>`
    : `<form method="post" action="${url}/power" data-confirm="Stop ${esc(s.name)}? Visitors will see a 'site paused' page."><input type="hidden" name="action" value="stop"><button class="btn ghost">Stop</button></form>
<form method="post" action="${url}/power"><input type="hidden" name="action" value="restart"><button class="btn ghost">Restart</button></form>`;
  const deploys = (s.deploys || []).map(d => `<tr><td>${when(d.t)}</td><td>${d.ok ? '<span class="pill live">OK</span>' : '<span class="pill stopped">Failed</span>'}</td><td>${esc(d.kind)}</td>
<td>${d.ok ? `${d.files} files · ${fmtBytes(d.bytes)}` : `<span class="small">${esc(d.error)}</span>`}</td><td class="right">${d.secs != null ? d.secs + 's' : ''}</td></tr>`).join('');
  return layout(c, s.name, `${pageHead('Site', `${esc(s.name)} ${statusPill(status)}`, `<a class="btn primary" href="${url}/files">Files</a>${power}`)}
<div class="doms big">${domains.map(d => `<a href="https://${esc(d)}" target="_blank" rel="noopener">${esc(d)} ${icon('external', 'sm')}</a>`).join('')}</div>
<div class="stats three">
<div class="stat"><div class="stat-label">Last deploy</div><div class="stat-value sm">${when(s.lastDeploy)}</div><div class="stat-sub">${s.lastDeploySecs != null ? `took ${s.lastDeploySecs}s` : '&nbsp;'}</div></div>
<div class="stat"><div class="stat-label">Files</div><div class="stat-value sm">${s.files || 0}</div><div class="stat-sub">${fmtBytes(s.bytes)}</div></div>
<div class="stat"><div class="stat-label">Created</div><div class="stat-value sm">${when(s.created)}</div><div class="stat-sub">${s.spa ? 'Single Page App' : 'Normal website'}</div></div>
</div>

<section class="card"><h2>Deploy new version</h2>
<div class="drop" data-slug="${esc(s.slug)}"><p><b>Drop your website folder or a ZIP here</b><br><span class="muted">Up to ${maxMb} MB. Every file is checked before going live. If anything is missing, nothing changes.</span></p>
<div class="row center"><label class="btn primary">Choose folder<input type="file" webkitdirectory directory multiple hidden></label>
<label class="btn ghost">Choose ZIP or files<input type="file" multiple hidden></label></div>
<div class="bar"><i></i></div><div class="status muted"></div></div>
<div class="row">${hasPrev ? `<form method="post" action="${url}/rollback" data-confirm="Go back to the previous upload?"><button class="btn ghost">Undo last deploy</button></form>` : ''}
${s.lastDeploy ? `<a class="btn ghost" href="${url}/backup">Download ZIP of live files</a>` : ''}</div></section>

<div class="grid2">
<section class="panel"><div class="panel-head"><h2>Deploy history</h2></div><div class="table-wrap"><table><tbody>${deploys || '<tr><td class="empty">No deploys yet.</td></tr>'}</tbody></table></div></section>
<section class="panel"><div class="panel-head"><h2>Activity</h2><a class="btn small ghost" href="/activity?site=${u(s.slug)}">View all</a></div>${activityList(activity, false)}</section>
</div>

<section class="card"><h2>Details</h2><form method="post" action="${url}/settings" class="form">
<label>Site name<input name="name" value="${esc(s.name)}"></label>
<label>Extra domains (one per line). The test link <code>${esc(domains[0])}</code> always works.<textarea name="domains" rows="3">${esc((s.domains || []).join('\n'))}</textarea></label>
<label class="check"><input type="checkbox" name="spa" ${s.spa ? 'checked' : ''}> Single Page App (React or Vue: unknown links open index.html)</label>
<p class="muted small">Folder on server: <code>${esc(folder)}</code> · <a href="/logs?site=${u(s.slug)}">View logs</a></p>
<div><button class="btn primary">Save</button></div></form></section>

<section class="card danger-zone"><h2>Delete site</h2><p class="muted">Removes the site, all its files and its logs. This can't be undone.</p>
<form method="post" action="${url}/delete" class="row"><input name="confirm" placeholder="Type ${esc(s.slug)} to confirm" required autocomplete="off"><button class="btn danger">Delete forever</button></form></section>`);
}

// ---------- file manager ----------
function crumbs(slug, dir) {
  const parts = dir ? dir.split('/') : [];
  let acc = '';
  return `<nav class="crumbs"><a href="/sites/${u(slug)}/files">root</a>${parts.map(p => { acc += (acc ? '/' : '') + p; return ` / <a href="/sites/${u(slug)}/files?dir=${u(acc)}">${esc(p)}</a>`; }).join('')}</nav>`;
}
function files(c, { site, dir, items, q, parentOf }) {
  const base = `/sites/${u(site.slug)}/files`;
  const rel = n => (dir ? dir + '/' : '') + n;
  const rows = items.map(i => {
    const r = rel(i.name);
    const open = i.dir ? `${base}?dir=${u(r)}` : i.text ? `${base}/edit?path=${u(r)}` : `${base}/download?path=${u(r)}`;
    return `<tr><td><a class="fname" href="${open}">${icon(i.dir ? 'folder' : 'file', i.dir ? 'fold' : '')}${esc(i.name)}</a></td>
<td class="right muted">${i.dir ? '—' : fmtBytes(i.size)}</td><td class="muted">${when(i.mtime && new Date(i.mtime).toISOString())}</td>
<td class="right nowrap">${!i.dir ? `<a class="btn small ghost" href="${base}/download?path=${u(r)}">Download</a>` : ''}
<button type="button" class="btn small ghost" data-rename="${esc(r)}" data-name="${esc(i.name)}">Rename</button>
<form method="post" action="${base}/delete" class="inline" data-confirm="Delete ${esc(i.name)}${i.dir ? ' and everything inside it' : ''}?"><input type="hidden" name="path" value="${esc(r)}"><button class="btn small danger">Delete</button></form></td></tr>`;
  }).join('');
  return layout(c, 'Files · ' + site.name, `${pageHead(site.name, 'Files', `<a class="btn ghost" href="/sites/${u(site.slug)}">← Back to site</a>`)}
<section class="panel"><div class="panel-head wrap">${crumbs(site.slug, dir)}
<form method="get" class="row"><input type="hidden" name="dir" value="${esc(dir)}"><input name="q" value="${esc(q)}" placeholder="Filter this folder…"></form></div>
<div class="toolbar">
<form method="post" action="${base}/new" class="row"><input type="hidden" name="dir" value="${esc(dir)}"><input name="name" placeholder="new-name.html" required>
<button class="btn small ghost" name="kind" value="file">New file</button><button class="btn small ghost" name="kind" value="folder">New folder</button></form>
<div class="row fm-upload" data-slug="${esc(site.slug)}" data-dir="${esc(dir)}"><label class="btn small primary">Upload files<input type="file" multiple hidden></label>
<label class="check small"><input type="checkbox" data-unzip> Unzip .zip files</label><span class="status muted small"></span></div></div>
<div class="table-wrap"><table><thead><tr><th>Name</th><th class="right">Size</th><th>Changed</th><th></th></tr></thead><tbody>
${dir ? `<tr><td colspan="4"><a class="fname" href="${base}?dir=${u(parentOf(dir))}">${icon('folder', 'fold')}..</a></td></tr>` : ''}
${rows || '<tr><td colspan="4" class="empty">This folder is empty. Drop files on this page to upload.</td></tr>'}
</tbody></table></div></section>
<p class="muted small">Changes here go live right away. Old copies of edited files are kept (last 5), and you can undo a whole deploy from the site page.</p>
<dialog id="rename"><form method="post" action="${base}/rename" class="form"><h2>Rename</h2><input type="hidden" name="path"><input name="name" required>
<div class="row"><button class="btn primary">Rename</button><button type="button" class="btn link" data-close>Cancel</button></div></form></dialog>`);
}

function editFile(c, { site, rel, content, mtime, history, parentOf }) {
  const base = `/sites/${u(site.slug)}/files`;
  return layout(c, rel, `${pageHead(site.name, esc(rel), `<a class="btn ghost" href="${base}?dir=${u(parentOf(rel))}">← Back to files</a>`)}
<form method="post" action="${base}/save" class="editor" id="editor"><input type="hidden" name="path" value="${esc(rel)}"><input type="hidden" name="mtime" value="${mtime}">
<textarea name="content" spellcheck="false" wrap="off">${esc(content)}</textarea>
<div class="row"><button class="btn primary">Save</button><span class="muted small">Ctrl+S saves. The old version is kept below.</span></div></form>
${history.length ? `<section class="panel"><div class="panel-head"><h2>Old copies</h2></div><table><tbody>${history.map(h => `<tr><td>${when(new Date(h.t).toISOString())}</td>
<td class="right"><form method="post" action="${base}/restore" data-confirm="Put this old copy back?"><input type="hidden" name="path" value="${esc(rel)}"><input type="hidden" name="id" value="${esc(h.id)}"><button class="btn small ghost">Restore</button></form></td></tr>`).join('')}</tbody></table></section>` : ''}`);
}

// ---------- domains ----------
function domains(c, { rows, serverIp, base }) {
  return layout(c, 'Domains & SSL', `${pageHead('Network', 'Domains & SSL')}
<div class="hint">SSL certificates are made and renewed for you (Let's Encrypt). A domain only gets one once its DNS points here.
${serverIp ? `Server IP: <code>${esc(serverIp)}</code>.` : 'Tip: set <code>SERVER_IP</code> so this page can tell you if DNS points to the right server.'}</div>
<section class="panel"><div class="table-wrap"><table><thead><tr><th>Domain</th><th>Site</th><th>DNS</th><th>SSL</th><th>Expires</th></tr></thead><tbody>
${rows.map(r => `<tr data-check="${esc(r.domain)}"><td><a href="https://${esc(r.domain)}" target="_blank" rel="noopener">${esc(r.domain)}</a>${r.domain.endsWith('.' + base) ? ' <span class="pill tag">test link</span>' : ''}</td>
<td><a href="/sites/${u(r.site.slug)}">${esc(r.site.name)}</a></td><td data-dns><span class="muted">Checking…</span></td><td data-ssl><span class="muted">…</span></td><td data-exp class="muted">…</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No domains yet.</td></tr>'}
</tbody></table></div></section>`);
}

// ---------- logs ----------
function logs(c, { sites, slug, kind, q, rows }) {
  return layout(c, 'Logs', `${pageHead('Visitors', 'Logs')}
<form class="filters" method="get"><select name="site" onchange="this.form.submit()">${sites.map(s => `<option value="${esc(s.slug)}"${s.slug === slug ? ' selected' : ''}>${esc(s.name)}</option>`).join('') || '<option>No sites</option>'}</select>
<select name="kind" onchange="this.form.submit()"><option value="all">All requests</option><option value="errors"${kind === 'errors' ? ' selected' : ''}>Errors only (404, 500…)</option></select>
<input name="q" value="${esc(q)}" placeholder="Search page, IP, status…"><button class="btn ghost">Search</button></form>
<section class="panel"><div class="table-wrap"><table class="mono"><thead><tr><th>Time</th><th>Status</th><th>Page</th><th>IP</th><th class="right">Size</th><th class="right">ms</th></tr></thead><tbody>
${rows.map(r => `<tr><td class="nowrap">${when(r.t)}</td><td><span class="code s${String(r.s)[0]}">${r.s}</span></td><td class="path" title="${esc(r.ua)}">${esc(r.m)} ${esc(r.p)}</td><td>${esc(r.ip)}</td><td class="right">${fmtBytes(r.b)}</td><td class="right">${r.ms}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No visits logged yet.</td></tr>'}
</tbody></table></div></section><p class="muted small">Showing the newest 500. Each site keeps about 10 MB of logs, older lines are dropped.</p>`);
}

// ---------- account ----------
function account(c, { changed }) {
  return layout(c, 'Account', `${pageHead('You', 'Account')}
<section class="card narrow"><h2>Change password</h2>${changed ? `<p class="muted small">Last changed ${when(changed)}</p>` : ''}
<form method="post" action="/account/password" class="form">
<label>Current password<span class="pw-wrap"><input type="password" name="current" required autocomplete="current-password"><button type="button" class="pw-eye" data-eye aria-label="Show password">👁</button></span></label>
<label>New password (10+ characters)<span class="pw-wrap"><input type="password" name="next" required minlength="10" autocomplete="new-password"><button type="button" class="pw-eye" data-eye aria-label="Show password">👁</button></span></label>
<label>New password again<input type="password" name="next2" required minlength="10" autocomplete="new-password"></label>
<div><button class="btn primary">Change password</button></div></form></section>
<a class="btn ghost" href="/logout">Log out</a>`);
}

module.exports = { esc, fmtBytes, layout, login, dashboard, activity, sites, newSite, siteDetail, files, editFile, domains, logs, account };
