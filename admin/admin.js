/* みるみる診断 管理画面。データはすべて textContent で表示し、HTMLとして解釈しない */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const el = (tag, attrs, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v === true) n.setAttribute(k, '');
      else if (v !== false && v != null) n.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null) n.append(c.nodeType ? c : document.createTextNode(String(c)));
    return n;
  };
  const toast = m => { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 2200); };
  async function api(path, opt = {}) {
    const res = await fetch('/api/admin/' + path, {
      method: opt.method || 'GET',
      headers: opt.body ? { 'content-type': 'application/json' } : {},
      body: opt.body ? JSON.stringify(opt.body) : undefined,
      credentials: 'same-origin',
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(j.error || ('エラー ' + res.status)); e.data = j; throw e; }
    return j;
  }
  const fmt = n => (n || 0).toLocaleString('ja-JP');
  const pct = (a, b) => b ? (a / b * 100).toFixed(1) + '%' : '-';

  // ---- 共通データ ----------------------------------------------------------
  let catalog = { diagnoses: [] }, asps = [], ads = [];
  const diagByKey = k => catalog.diagnoses.find(d => d.key === k);
  const diagTitle = k => (diagByKey(k) || {}).title || k;
  const resultName = (d, r) => { const dg = diagByKey(d); const x = dg && dg.results.find(x => x.id === r); return x ? x.name : r; };
  const allGenres = () => [...new Set(catalog.diagnoses.flatMap(d => d.genres || []).concat(ads.flatMap(a => a.genres)))];

  // ---- タブ ----------------------------------------------------------------
  document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
  function showTab(t) {
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
    for (const s of ['dash', 'ads', 'asps', 'sense']) $('#tab-' + s).hidden = s !== t;
    if (t === 'dash') loadStats();
    if (t === 'ads') renderAds();
    if (t === 'asps') renderAsps();
    if (t === 'sense') loadSense();
  }

  async function init() {
    try { $('#me').textContent = (await api('me')).email; } catch (e) { document.body.textContent = '管理者としてログインしていません。'; return; }
    try { catalog = await (await fetch('/catalog.json', { cache: 'no-store' })).json(); } catch (e) { }
    await reload();
    for (const sel of ['#fDiag', '#tDiag', '#resDiag']) {
      if (sel === '#fDiag') { /* 先頭の「すべて」を残す */ } else $(sel).textContent = '';
      for (const d of catalog.diagnoses) $(sel).append(el('option', { value: d.key }, d.title));
    }
    loadStats();
  }
  async function reload() {
    asps = (await api('asps')).asps;
    ads = (await api('ads')).ads;
    const f = $('#fAsp'), cur = f.value; f.textContent = ''; f.append(el('option', { value: '' }, 'すべて'));
    for (const a of asps) f.append(el('option', { value: a.id }, a.name));
    f.value = cur;
  }

  // ---- 分析 -----------------------------------------------------------------
  $('#range').addEventListener('change', loadStats);
  $('#resDiag').addEventListener('change', () => last && renderResTable(last));
  let last = null;
  async function loadStats() {
    let s;
    try { s = await api('stats?range=' + $('#range').value); } catch (e) { toast(e.message); return; }
    last = s;
    $('#statNote').textContent = s.note;
    $('#rangeTxt').textContent = s.range === 'all' ? '全期間（〜' + s.to + '）' : s.from + ' 〜 ' + s.to;
    const T = Object.fromEntries(s.totals.map(x => [x.metric, x.n]));
    const k = [
      ['診断ページ閲覧数', fmt(T.view)], ['診断開始数', fmt(T.start)], ['診断完了数', fmt(T.complete)],
      ['完了率（完了/開始）', pct(T.complete, T.start)], ['結果表示数', fmt(T.result)], ['広告表示数', fmt(T.imp)],
      ['広告クリック総数', fmt(T.click)], ['広告CTR（クリック/表示）', pct(T.click, T.imp)], ['結果→広告クリック率', pct(T.click, T.result)],
    ];
    $('#kpis').replaceChildren(...k.map(([a, b]) => el('div', { class: 'kpi' }, el('small', {}, a), el('b', {}, b))));

    // 日別（期間内の全日を並べる）
    const days = []; for (let d = new Date(s.from === '0000-01-01' ? (s.daily[0] || { day: s.to }).day : s.from); d <= new Date(s.to); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    const pick = (arr, key) => { const m = {}; for (const x of arr) (m[x[key]] = m[x[key]] || {})[x.metric] = x.n; return m; };
    const dm = pick(s.daily, 'day');
    lineChart($('#chartDaily'), days.slice(-366), [['閲覧', 'view', '#3d7fd9'], ['完了', 'complete', '#4cae7a'], ['広告クリック', 'click', '#e6002d']], dm);
    const mm = pick(s.monthly, 'month');
    lineChart($('#chartMonthly'), Object.keys(mm), [['閲覧', 'view', '#3d7fd9'], ['完了', 'complete', '#4cae7a'], ['広告クリック', 'click', '#e6002d']], mm, true);

    // 診断別
    const D = pick(s.byDiag, 'diag');
    const dRows = Object.entries(D).map(([k, v]) => [k, v]).sort((a, b) => (b[1].view || 0) - (a[1].view || 0));
    $('#tblDiag').replaceChildren(table(['診断', '閲覧', '開始', '完了', '完了率', 'クリック', '結果→広告'],
      dRows.map(([k, v]) => [diagTitle(k), fmt(v.view), fmt(v.start), fmt(v.complete), pct(v.complete, v.start), fmt(v.click), pct(v.click, v.result)])));
    // 広告別
    const A = {}; for (const x of s.byAd) { const a = A[x.ad_id] = A[x.ad_id] || { asp: x.asp }; a[x.metric] = (a[x.metric] || 0) + x.n; }
    const aRows = Object.entries(A).sort((a, b) => (b[1].click || 0) - (a[1].click || 0));
    $('#tblAd').replaceChildren(table(['広告', 'ASP', 'クリック', '表示', 'CTR'],
      aRows.map(([id, v]) => [s.adNames[id] || '（削除済み #' + id + '）', s.aspNames[v.asp] || v.asp, fmt(v.click), fmt(v.imp), pct(v.click, v.imp)])));
    // ASP別
    const P = pick(s.byAsp, 'asp');
    $('#tblAsp').replaceChildren(table(['ASP', 'クリック', '表示', 'CTR'],
      Object.entries(P).sort((a, b) => (b[1].click || 0) - (a[1].click || 0)).map(([k, v]) => [s.aspNames[k] || k, fmt(v.click), fmt(v.imp), pct(v.click, v.imp)])));
    renderResTable(s);
  }
  function renderResTable(s) {
    const d = $('#resDiag').value;
    const R = {}; for (const x of s.byResult) if (x.diag === d) (R[x.result] = R[x.result] || {})[x.metric] = x.n;
    const rows = Object.entries(R).sort((a, b) => (b[1].result || 0) - (a[1].result || 0));
    $('#tblRes').replaceChildren(table(['結果', '表示回数', '広告クリック', '結果→広告'], rows.map(([r, v]) => [resultName(d, r), fmt(v.result), fmt(v.click), pct(v.click, v.result)])));
  }
  function table(head, rows) {
    if (!rows.length) return el('p', { class: 'muted' }, 'この期間のデータはまだありません');
    return el('table', {}, el('thead', {}, el('tr', {}, head.map((h, i) => el('th', { class: i ? 'n' : '' }, h)))),
      el('tbody', {}, rows.map(r => el('tr', {}, r.map((c, i) => el('td', { class: i ? 'n' : '' }, c))))));
  }
  function lineChart(box, xs, series, data, bars) {
    const NS = 'http://www.w3.org/2000/svg', W = 900, H = 240, L = 44, B = 26, T = 10, R = 10;
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const mk = (t, a) => { const n = document.createElementNS(NS, t); for (const k in a) n.setAttribute(k, a[k]); return n; };
    if (!xs.length) { box.replaceChildren(el('p', { class: 'muted' }, 'データがありません')); return; }
    const max = Math.max(1, ...xs.flatMap(x => series.map(s => (data[x] || {})[s[1]] || 0)));
    const nice = Math.pow(10, Math.floor(Math.log10(max))); const top = Math.ceil(max / nice) * nice;
    const X = i => L + (xs.length === 1 ? (W - L - R) / 2 : i * (W - L - R) / (xs.length - 1));
    const Y = v => H - B - v / top * (H - B - T);
    for (let g = 0; g <= 4; g++) {
      const v = top * g / 4;
      svg.append(mk('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), stroke: '#eee' }));
      const t = mk('text', { x: L - 6, y: Y(v) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#888' }); t.textContent = fmt(Math.round(v)); svg.append(t);
    }
    const step = Math.max(1, Math.ceil(xs.length / 8));
    xs.forEach((x, i) => { if (i % step && !(i === xs.length - 1 && i % step > step / 2)) return; const t = mk('text', { x: X(i), y: H - 6, 'text-anchor': 'middle', 'font-size': 11, fill: '#888' }); t.textContent = bars ? x : x.slice(5); svg.append(t); });
    series.forEach(([name, key, col], si) => {
      if (bars) {
        const bw = Math.min(28, (W - L - R) / xs.length / (series.length + 1));
        xs.forEach((x, i) => { const v = (data[x] || {})[key] || 0; svg.append(mk('rect', { x: X(i) + (si - series.length / 2) * bw, y: Y(v), width: bw - 2, height: H - B - Y(v), fill: col, rx: 2 })); });
      } else {
        svg.append(mk('polyline', { points: xs.map((x, i) => X(i) + ',' + Y((data[x] || {})[key] || 0)).join(' '), fill: 'none', stroke: col, 'stroke-width': 2, 'stroke-linejoin': 'round' }));
      }
    });
    box.replaceChildren(svg, el('div', { class: 'legend' }, series.map(([n, , c]) => el('span', {}, el('i', { style: 'background:' + c }), n))));
  }

  // ---- 広告一覧 ------------------------------------------------------------
  for (const id of ['#fAsp', '#fDiag', '#fPub']) $(id).addEventListener('change', renderAds);
  $('#fText').addEventListener('input', renderAds);
  function filtered() {
    const fa = $('#fAsp').value, fd = $('#fDiag').value, fp = $('#fPub').value, ft = $('#fText').value.trim();
    return ads.filter(a => (!fa || a.asp === fa) && (!fd || a.targets.some(t => t.diag === fd)) &&
      (fp === '' || a.published === (fp === '1')) && (!ft || a.name.includes(ft)));
  }
  function targetText(a) {
    if (!a.targets.length) return a.genres.length ? 'ジャンル: ' + a.genres.join('・') : '（表示先なし）';
    const g = {}; for (const t of a.targets) (g[t.diag] = g[t.diag] || []).push(t.result);
    return Object.entries(g).map(([d, rs]) => diagTitle(d) + '：' + (rs.includes('*') ? 'すべての結果' : rs.map(r => resultName(d, r)).join('・'))).join(' / ');
  }
  function renderAds() {
    const list = filtered();
    const aspName = id => (asps.find(a => a.id === id) || {}).name || id;
    $('#adList').replaceChildren(...(list.length ? list.map(a => el('div', { class: 'adrow' + (a.published ? '' : ' off') },
      el('div', { class: 'ord' },
        el('button', { class: 'icon', title: '上へ', onclick: () => move(a.id, -1) }, '▲'),
        el('button', { class: 'icon', title: '下へ', onclick: () => move(a.id, 1) }, '▼')),
      a.image_url ? el('img', { src: a.image_url, alt: '', loading: 'lazy' }) : el('div', { class: 'ph' }),
      el('div', {},
        el('div', {}, el('span', { class: 'pill ' + (a.published ? 'on' : 'off') }, a.published ? '公開中' : '非公開'), el('b', {}, a.name)),
        el('div', { class: 'meta' }, aspName(a.asp) + '　|　' + targetText(a)),
        el('div', { class: 'meta' }, a.url)),
      el('div', { class: 'ops' },
        el('button', { onclick: () => togglePub(a) }, a.published ? '非公開にする' : '公開する'),
        el('button', { onclick: () => openAd(a) }, '編集'),
        el('button', { onclick: () => openAd({ ...a, id: null, name: a.name + '（コピー）', published: false }) }, '複製'),
        el('button', { class: 'danger', onclick: () => delAd(a) }, '削除')))) : [el('p', { class: 'muted' }, '広告はまだありません。「＋ 新しい広告」から登録してください。')]));
  }
  async function move(id, dir) {
    const order = ads.map(a => a.id);
    const i = order.indexOf(id), j = i + dir;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    try { await api('ads/reorder', { method: 'POST', body: { ids: order } }); await reload(); renderAds(); } catch (e) { toast(e.message); }
  }
  async function togglePub(a) {
    try { await api('ads/' + a.id, { method: 'PATCH', body: { published: !a.published } }); await reload(); renderAds(); toast(a.published ? '非公開にしました' : '公開しました'); } catch (e) { toast(e.message); }
  }
  async function delAd(a) {
    if (!confirm('「' + a.name + '」を削除します。元に戻せません。（これまでのクリック数の記録は残ります）')) return;
    try { await api('ads/' + a.id, { method: 'DELETE' }); await reload(); renderAds(); toast('削除しました'); } catch (e) { toast(e.message); }
  }

  // ---- 広告の編集 -----------------------------------------------------------
  let editing = null, tg = {}, gs = new Set();
  $('#newAd').addEventListener('click', () => openAd(null));
  $('#adCancel').addEventListener('click', () => $('#adDlg').close());
  function openAd(a) {
    editing = a && a.id ? a.id : null;
    const f = $('#adForm');
    f.reset();
    $('#adDlgTtl').textContent = editing ? '広告を編集' : '新しい広告';
    f.asp.replaceChildren(...asps.filter(x => x.enabled).map(x => el('option', { value: x.id }, x.name)));
    a = a || {};
    for (const k of ['name', 'url', 'image_url', 'pixel_url', 'intro', 'description']) f[k].value = a[k] || '';
    if (a.asp) f.asp.value = a.asp;
    f.sort.value = a.sort != null && editing ? a.sort : '';
    f.published.checked = !!a.published;
    tg = {}; for (const t of a.targets || []) (tg[t.diag] = tg[t.diag] || new Set()).add(t.result);
    gs = new Set(a.genres || []);
    drawTargets(); drawGenres();
    $('#adErr').textContent = '';
    $('#adDlg').showModal();
  }
  $('#tAdd').addEventListener('click', () => { const d = $('#tDiag').value; if (d && !tg[d]) { tg[d] = new Set(['*']); drawTargets(); } });
  function drawTargets() {
    $('#targets').replaceChildren(...Object.keys(tg).map(d => {
      const dg = diagByKey(d) || { results: [] };
      const all = tg[d].has('*');
      const box = el('div', { class: 'tg' },
        el('div', { class: 'hd' }, diagTitle(d), el('button', { type: 'button', class: 'danger', onclick: () => { delete tg[d]; drawTargets(); } }, '外す')),
        el('label', { class: 'chk' }, el('input', { type: 'checkbox', checked: all, onchange: e => { tg[d] = new Set(e.target.checked ? ['*'] : []); drawTargets(); } }), 'この診断のすべての結果'));
      if (!all) box.append(el('div', { class: 'chips' }, dg.results.map(r => el('label', {},
        el('input', { type: 'checkbox', checked: tg[d].has(r.id), onchange: e => { e.target.checked ? tg[d].add(r.id) : tg[d].delete(r.id); } }), r.name))));
      return box;
    }));
    if (!Object.keys(tg).length) $('#targets').append(el('p', { class: 'muted' }, '未指定（下のジャンルが一致する診断に表示）'));
  }
  function drawGenres() {
    const names = [...new Set(allGenres().concat([...gs]))];
    $('#genreBox').replaceChildren(...names.map(g => el('label', {}, el('input', { type: 'checkbox', checked: gs.has(g), onchange: e => e.target.checked ? gs.add(g) : gs.delete(g) }), g)));
  }
  $('#genreNew').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const v = e.target.value.trim(); if (v) { gs.add(v); e.target.value = ''; drawGenres(); } } });
  $('#adForm').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const targets = Object.entries(tg).flatMap(([d, rs]) => [...rs].map(r => ({ diag: d, result: r })));
    const empty = Object.entries(tg).filter(([, rs]) => !rs.size).map(([d]) => diagTitle(d));
    if (empty.length) { $('#adErr').textContent = '結果を1つ以上選ぶか「すべての結果」にしてください：' + empty.join('、'); return; }
    const body = {
      name: f.name.value, asp: f.asp.value, url: f.url.value.trim(), image_url: f.image_url.value.trim(), pixel_url: f.pixel_url.value.trim(),
      intro: f.intro.value, description: f.description.value, published: f.published.checked, genres: [...gs], targets,
    };
    if (f.sort.value !== '') body.sort = +f.sort.value;
    try {
      await api('ads' + (editing ? '/' + editing : ''), { method: editing ? 'PUT' : 'POST', body });
      $('#adDlg').close(); await reload(); renderAds(); toast('保存しました');
    } catch (err) { $('#adErr').textContent = err.message; }
  });

  // ---- CSV ------------------------------------------------------------------
  const COLS = ['id', 'name', 'asp', 'url', 'image_url', 'pixel_url', 'intro', 'description', 'genres', 'targets', 'published', 'sort'];
  const csvCell = v => { v = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  $('#exportCsv').addEventListener('click', () => {
    const lines = [COLS.join(',')].concat(ads.map(a => [a.id, a.name, a.asp, a.url, a.image_url, a.pixel_url, a.intro, a.description, a.genres.join('|'),
      a.targets.map(t => t.diag + ':' + t.result).join('|'), a.published ? 1 : 0, a.sort].map(csvCell).join(',')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' });
    const link = el('a', { href: URL.createObjectURL(blob), download: 'mirumiru-ads-' + new Date().toISOString().slice(0, 10) + '.csv' });
    document.body.append(link); link.click(); link.remove();
  });
  function parseCsv(text) {
    const rows = []; let row = [], cur = '', q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(x => x.trim()));
  }
  $('#importCsv').addEventListener('change', async e => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    const rows = parseCsv(await file.text());
    const head = rows.shift() || [];
    const idx = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
    if (!('name' in idx && 'url' in idx && 'asp' in idx)) { alert('1行目に name, asp, url などの列名が必要です（CSV書き出しの形式）'); return; }
    const g = (r, k) => (k in idx ? r[idx[k]] || '' : '').replace(/^'(?=[=+\-@])/, '');
    const data = rows.map(r => ({
      id: parseInt(g(r, 'id'), 10) || undefined, name: g(r, 'name'), asp: g(r, 'asp'), url: g(r, 'url').trim(), image_url: g(r, 'image_url').trim(), pixel_url: g(r, 'pixel_url').trim(),
      intro: g(r, 'intro'), description: g(r, 'description'), genres: g(r, 'genres').split('|').map(s => s.trim()).filter(Boolean),
      targets: g(r, 'targets').split('|').map(s => s.trim()).filter(Boolean).map(s => { const [d, rr] = s.split(':'); return { diag: d, result: rr || '*' }; }),
      published: g(r, 'published').trim() === '1', sort: g(r, 'sort') === '' ? undefined : +g(r, 'sort'),
    }));
    if (!confirm(data.length + '件を取り込みます。id が一致する広告は上書きされます。よろしいですか？')) return;
    try { const r = await api('ads/import', { method: 'POST', body: { rows: data } }); await reload(); renderAds(); toast(r.count + '件取り込みました'); }
    catch (err) { alert(err.message + '\n' + ((err.data && err.data.errors) || []).slice(0, 15).map(x => x.row + '行目: ' + x.error).join('\n')); }
  });

  // ---- ASP --------------------------------------------------------------------
  $('#newAsp').addEventListener('click', () => openAsp(null));
  $('#aspCancel').addEventListener('click', () => $('#aspDlg').close());
  function renderAsps() {
    $('#aspList').replaceChildren(...asps.map(a => el('div', { class: 'aspcard' },
      el('div', {}, el('b', {}, a.name), ' ', el('span', { class: 'pill ' + (a.enabled ? 'on' : 'off') }, a.enabled ? '有効' : '無効'),
        el('div', {}, el('code', {}, 'リンク: ' + a.link_domains.join(', '))), el('div', {}, el('code', {}, '画像: ' + a.image_domains.join(', '))),
        a.note ? el('div', { class: 'muted' }, a.note) : null,
        el('div', { class: 'muted' }, '広告 ' + ads.filter(x => x.asp === a.id).length + ' 件')),
      el('button', { onclick: () => openAsp(a) }, '編集'))));
  }
  function openAsp(a) {
    const f = $('#aspForm'); f.reset();
    a = a || { enabled: true, link_domains: [], image_domains: [] };
    f.id.value = a.id || ''; f.id.readOnly = !!a.id; f.name.value = a.name || '';
    f.link_domains.value = a.link_domains.join('\n'); f.image_domains.value = a.image_domains.join('\n');
    f.note.value = a.note || ''; f.enabled.checked = !!a.enabled;
    $('#aspErr').textContent = ''; $('#aspDlg').showModal();
  }
  $('#aspForm').addEventListener('submit', async e => {
    e.preventDefault(); const f = e.target;
    const lines = s => s.split(/\s+/).map(x => x.trim()).filter(Boolean);
    try {
      await api('asps', { method: 'PUT', body: { id: f.id.value.trim(), name: f.name.value, link_domains: lines(f.link_domains.value), image_domains: lines(f.image_domains.value), note: f.note.value, enabled: f.enabled.checked } });
      $('#aspDlg').close(); await reload(); renderAsps(); toast('保存しました');
    } catch (err) { $('#aspErr').textContent = err.message; }
  });

  // ---- AdSense ---------------------------------------------------------------
  async function loadSense() {
    const s = await api('settings/adsense'); const f = $('#senseForm');
    f.enabled.checked = !!s.enabled; f.client.value = s.client || ''; f.result.value = (s.slots || {}).result || ''; f.top.value = (s.slots || {}).top || '';
  }
  $('#senseForm').addEventListener('submit', async e => {
    e.preventDefault(); const f = e.target;
    try { await api('settings/adsense', { method: 'PUT', body: { enabled: f.enabled.checked, client: f.client.value.trim(), slots: { result: f.result.value.trim(), top: f.top.value.trim() } } }); toast('保存しました'); }
    catch (err) { toast(err.message); }
  });

  init();
})();
