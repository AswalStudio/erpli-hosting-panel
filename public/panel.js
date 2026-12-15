// Small bits of behaviour for the panel pages.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// Times: show local time and "3 hours ago".
function ago(d) {
  const s = (Date.now() - d) / 1000;
  if (s < 60) return 'just now';
  const m = s / 60, h = m / 60, dd = h / 24;
  if (m < 60) return Math.floor(m) + ' min ago';
  if (h < 24) return Math.floor(h) + ' h ago';
  if (dd < 30) return Math.floor(dd) + ' d ago';
  return d.toLocaleDateString();
}
$$('time[datetime]').forEach(t => {
  const d = new Date(t.getAttribute('datetime'));
  if (isNaN(d)) return;
  t.title = d.toLocaleString();
  t.textContent = ago(d);
});

// Show / hide password
$$('[data-eye]').forEach(b => b.addEventListener('click', () => {
  const i = b.parentElement.querySelector('input');
  const show = i.type === 'password';
  i.type = show ? 'text' : 'password';
  b.setAttribute('aria-pressed', show); b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
}));

// Phone menu, dark mode
$$('[data-drawer]').forEach(b => b.addEventListener('click', () => document.body.firstElementChild.classList.toggle('drawer-open')));
$$('[data-theme]').forEach(b => b.addEventListener('click', () => {
  const dark = document.documentElement.classList.toggle('dark');
  try { localStorage.theme = dark ? 'dark' : 'light'; } catch {}
}));

// "Are you sure?" on risky forms, clickable table rows
$$('form[data-confirm]').forEach(f => f.addEventListener('submit', e => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));
$$('tr[data-href]').forEach(tr => tr.addEventListener('click', e => { if (!e.target.closest('a,button,form')) location.href = tr.dataset.href; }));

// Dashboard: refresh CPU / memory / disk
function fmt(b) { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return b.toFixed(i ? 1 : 0) + ' ' + u[i]; }
// Dashboard: day-long CPU / memory / disk charts, like a heart monitor.
const histEl = $('#history');
if (histEl) {
  const DAY = 24 * 3600e3;
  const series = { cpu: [], mem: [], disk: [] };
  for (const p of JSON.parse(histEl.textContent)) for (const k in series) series[k].push({ t: p.t, v: p[k] });
  const W = 1000, H = 140;
  const level = v => v > 85 ? 'bad' : v > 65 ? 'warn' : 'ok';
  const hhmm = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function draw(id) {
    const box = $(`[data-chart="${id}"]`), pts = series[id], now = Date.now();
    const x = t => ((t - (now - DAY)) / DAY) * W, y = v => H - (Math.max(0, Math.min(100, v)) / 100) * H;
    let grid = '';
    for (const g of [25, 50, 75]) grid += `<line x1="0" x2="${W}" y1="${y(g)}" y2="${y(g)}" class="grid"/>`;
    let labels = '';
    for (let h = 0; h <= 24; h += 6) { const t = now - DAY + h * 3600e3; labels += `<span style="left:${h / 24 * 100}%">${h === 24 ? 'now' : hhmm(t)}</span>`; }
    let line = '', area = '', last = null;
    if (pts.length) {
      // Break the line where the server was off (gap over 3 minutes).
      let d = '';
      pts.forEach((p, i) => { const gap = i && p.t - pts[i - 1].t > 180e3; d += `${!i || gap ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`; });
      line = `<path d="${d}" class="line"/>`;
      area = `<path d="M${x(pts[0].t).toFixed(1)},${H}${d.replace(/^M/, 'L').replace(/M/g, 'L')}L${x(pts[pts.length - 1].t).toFixed(1)},${H}Z" class="area"/>`;
      last = pts[pts.length - 1];
    }
    const lv = last ? level(last.v) : 'ok';
    box.className = 'mon-chart ' + lv;
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${area}${line}</svg>
${last ? `<i class="beat" style="left:${x(last.t) / W * 100}%;top:${y(last.v) / H * 100}%"></i>` : ''}
<div class="axis">${labels}</div><div class="tip" hidden></div>
${pts.length < 3 ? '<div class="mon-empty">Collecting data… the line grows every minute.</div>' : ''}`;
    if (pts.length) {
      const vals = pts.map(p => p.v);
      $(`[data-avg="${id}"]`).textContent = 'avg ' + Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) + '%';
      $(`[data-peak="${id}"]`).textContent = 'peak ' + Math.round(Math.max(...vals)) + '%';
    }
  }
  // Hover: show the value at that time.
  $$('[data-chart]').forEach(box => {
    box.addEventListener('mousemove', e => {
      const pts = series[box.dataset.chart]; if (!pts.length) return;
      const r = box.getBoundingClientRect(), t = Date.now() - DAY + (e.clientX - r.left) / r.width * DAY;
      let best = pts[0]; for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
      const tip = $('.tip', box); tip.hidden = false;
      tip.style.left = Math.min(r.width - 90, Math.max(0, e.clientX - r.left - 45)) + 'px';
      tip.textContent = `${hhmm(best.t)} · ${Math.round(best.v)}%`;
    });
    box.addEventListener('mouseleave', () => { const t = $('.tip', box); if (t) t.hidden = true; });
  });
  const drawAll = () => Object.keys(series).forEach(draw);
  drawAll();

  const up = $('[data-uptime]');
  const showUp = s => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); up.textContent = (d ? d + 'd ' : '') + h + 'h ' + m + 'm'; };
  showUp(+up.dataset.uptime);
  const setNow = (id, v, sub) => {
    $(`[data-stat="${id}"]`).textContent = Math.round(v) + '%';
    $(`[data-monitor="${id}"]`).dataset.level = level(v);
    if (sub) $(`[data-sub="${id}"]`).textContent = sub;
  };
  ['cpu', 'mem', 'disk'].forEach(id => setNow(id, parseFloat($(`[data-stat="${id}"]`).textContent)));
  // Every 5 s: update the big numbers and push a live point so the line keeps moving.
  setInterval(async () => {
    try {
      const r = await fetch('/api/stats'); if (!r.ok) return;
      const s = await r.json(), t = Date.now();
      const now = { cpu: s.cpu, mem: s.mem.used / s.mem.total * 100, disk: s.disk ? s.disk.used / s.disk.total * 100 : 0 };
      setNow('cpu', now.cpu);
      setNow('mem', now.mem, fmt(s.mem.used) + ' of ' + fmt(s.mem.total));
      if (s.disk) setNow('disk', now.disk, fmt(s.disk.used) + ' of ' + fmt(s.disk.total));
      for (const k in series) {
        const arr = series[k];
        // Live points between saved minutes replace each other, so the line stays light.
        if (arr.length && arr[arr.length - 1].live) arr.pop();
        if (!arr.length || t - arr[arr.length - 1].t >= 60e3) arr.push({ t, v: now[k] });
        else arr.push({ t, v: now[k], live: true });
        while (arr.length && arr[0].t < t - DAY) arr.shift();
      }
      drawAll(); showUp(s.uptime);
    } catch {}
  }, 5000);
}

// Domains page: check DNS and SSL for each row
$$('tr[data-check]').forEach(async tr => {
  try {
    const r = await (await fetch('/api/domain-check?d=' + encodeURIComponent(tr.dataset.check))).json();
    $('[data-dns]', tr).innerHTML = r.dnsOk ? `<span class="pill live">OK</span> <span class="muted small">${r.ips.join(', ')}</span>`
      : r.ips.length ? `<span class="pill stopped">Wrong IP</span> <span class="muted small">${r.ips.join(', ')}</span>` : '<span class="pill stopped">Not set</span>';
    if (r.ssl.ok) {
      const days = Math.round((new Date(r.ssl.expires) - Date.now()) / 864e5);
      $('[data-ssl]', tr).innerHTML = `<span class="pill live">Secure</span> <span class="muted small">${r.ssl.issuer}</span>`;
      $('[data-exp]', tr).textContent = `in ${days} days`;
    } else {
      $('[data-ssl]', tr).innerHTML = `<span class="pill stopped">No SSL</span>`;
      $('[data-exp]', tr).textContent = r.ssl.error || (r.ssl.expires ? 'Not trusted' : '—');
    }
  } catch { $('[data-dns]', tr).textContent = 'Check failed'; }
});

// File editor: Ctrl+S saves, Tab inserts spaces, warn before leaving unsaved
const ed = $('#editor');
if (ed) {
  const ta = $('textarea', ed); let dirty = false;
  ta.addEventListener('input', () => { dirty = true; });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); dirty = true; }
  });
  document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); dirty = false; ed.submit(); } });
  ed.addEventListener('submit', () => { dirty = false; });
  addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
}

// File manager: rename dialog
const dlg = $('#rename');
$$('[data-rename]').forEach(b => b.addEventListener('click', () => {
  dlg.querySelector('[name=path]').value = b.dataset.rename;
  const n = dlg.querySelector('[name=name]'); n.value = b.dataset.name;
  dlg.showModal(); n.select();
}));
$$('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));

// File manager: upload into the current folder (button or drop anywhere on the page)
const fm = $('.fm-upload');
if (fm) {
  const status = $('.status', fm);
  const send = files => {
    if (!files.length) return;
    const fd = new FormData();
    fd.append('dir', fm.dataset.dir); fd.append('unzip', $('[data-unzip]', fm).checked ? '1' : '0');
    for (const f of files) fd.append('files', f, f.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/sites/${fm.dataset.slug}/files/upload`);
    xhr.upload.onprogress = e => { if (e.lengthComputable) status.textContent = 'Uploading ' + Math.round(e.loaded / e.total * 100) + '%'; };
    xhr.onload = () => {
      let r; try { r = JSON.parse(xhr.responseText); } catch { r = { ok: false, msg: 'Server error' }; }
      location.href = location.pathname + '?dir=' + encodeURIComponent(fm.dataset.dir) + (r.ok ? '&ok=' : '&err=') + encodeURIComponent(r.msg);
    };
    xhr.onerror = () => { status.textContent = 'Network error. Try again.'; };
    xhr.send(fd);
  };
  $('input[type=file]', fm).addEventListener('change', e => send([...e.target.files]));
  addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('fm-drop-over'); });
  addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('fm-drop-over'); });
  addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('fm-drop-over'); send([...e.dataTransfer.files]); });
}

// Site page: deploy a whole folder or ZIP (every file is checked on the server)
const JUNK = n => /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(n) || n.startsWith('__MACOSX/');
async function walk(entry, prefix, out) {
  if (entry.isFile) {
    const f = await new Promise((r, j) => entry.file(r, j));
    out.push({ file: f, path: prefix + f.name });
  } else if (entry.isDirectory) {
    const reader = entry.createReader(); let batch;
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
function deploy(zone, list) {
  list = list.filter(x => !JUNK(x.path));
  const status = $('.status', zone), bar = $('.bar > i', zone);
  if (!list.length) { status.textContent = 'No files found.'; return; }
  const slug = zone.dataset.slug;
  const isZip = list.length === 1 && /\.zip$/i.test(list[0].path);
  const total = list.reduce((a, x) => a + x.file.size, 0);
  const fd = new FormData();
  let url = `/sites/${slug}/upload`;
  if (isZip) fd.append('zip', list[0].file);
  else {
    url = `/sites/${slug}/upload-files`;
    fd.append('manifest', JSON.stringify(list.map(x => ({ p: x.path, s: x.file.size }))));
    for (const x of list) fd.append('files', x.file, x.path.split('/').pop());
  }
  zone.classList.add('busy');
  status.textContent = (isZip ? 'Uploading ZIP' : `Uploading ${list.length} files`) + ` (${fmt(total)})…`;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', url); xhr.setRequestHeader('Accept', 'application/json');
  xhr.upload.onprogress = e => { if (e.lengthComputable) { bar.style.width = (e.loaded / e.total * 100) + '%'; if (e.loaded === e.total) status.textContent = 'Checking every file…'; } };
  xhr.onload = () => {
    let r; try { r = JSON.parse(xhr.responseText); } catch { r = { ok: false, msg: 'Server error (' + xhr.status + ')' }; }
    location.href = location.pathname + (r.ok ? '?ok=' : '?err=') + encodeURIComponent(r.msg);
  };
  xhr.onerror = () => { zone.classList.remove('busy'); status.textContent = 'Network error. Nothing was changed. Try again.'; };
  xhr.send(fd);
}
$$('.drop').forEach(zone => {
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async e => { e.preventDefault(); zone.classList.remove('over'); deploy(zone, await filesFromDrop(e.dataTransfer)); });
  $$('input[type=file]', zone).forEach(inp => inp.addEventListener('change', () => deploy(zone, [...inp.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name })))));
});
