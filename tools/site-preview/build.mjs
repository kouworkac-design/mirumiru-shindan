#!/usr/bin/env node
// クラウド用サイトプレビュー（ReviewDeck のクラウド版）
//
// 静的サイトを複製して「プレビュー用サイト」を作り、各カードの画面を
// スマホ・PC の2サイズで撮影し、スワイプで LIKE / BAD を付けられる
// 確認ページ（index.html）と一緒に 1 フォルダへ書き出す。
// 書き出したフォルダは Claude が artifact として公開する（README.md 参照）。
//
// 使い方:  node tools/site-preview/build.mjs [--config path] [--out dir] [--only id,id]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return a;
}, []));
const cfgPath = path.resolve(args.config || path.join(HERE, 'config.json'));
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const SITE = path.resolve(path.dirname(cfgPath), cfg.siteDir || '.');
const OUT = path.resolve(args.out || path.join(SITE, '.preview-out'));
const only = args.only ? new Set(String(args.only).split(',')) : null;
const exclude = new Set(cfg.exclude || []);

// ---- 1. サイトを複製（公開しないファイルは除外） -------------------------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
const SITE_OUT = path.join(OUT, 'site');
const hash = crypto.createHash('sha256');

function copyTree(src, dst, rel = '') {
  for (const ent of fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? rel + '/' + ent.name : ent.name;
    if (exclude.has(r) || exclude.has(ent.name) && !rel) continue;
    if (ent.name.startsWith('.')) continue;
    const s = path.join(src, ent.name), d = path.join(dst, ent.name);
    if (ent.isDirectory()) { copyTree(s, d, r); continue; }
    fs.mkdirSync(dst, { recursive: true });
    let buf = fs.readFileSync(s);
    hash.update(r).update(buf);
    if (/\.html?$/i.test(ent.name)) buf = Buffer.from(rewriteHtml(buf.toString('utf8')));
    fs.writeFileSync(d, buf);
  }
}

// プレビューでは API が無いので、設定の mocks を返す小さな差し込みを入れる
const SHIM = `<script>/* site-preview shim */(()=>{const M=${JSON.stringify(cfg.mocks || {}).replace(/</g, '\\u003c')};
const svg=(t,c)=>'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="'+c+'"/><text x="120" y="128" font-size="26" text-anchor="middle" fill="#fff" font-family="sans-serif">'+t+'</text></svg>');
const fix=o=>{if(typeof o==='string'&&o.startsWith('sample:')){const p=o.split(':');return svg(p[1]||'見本',p[2]||'#888')}if(o&&typeof o==='object')for(const k in o)o[k]=fix(o[k]);return o};
const of=window.fetch&&window.fetch.bind(window);
window.fetch=function(u,o){let p='';try{p=new URL(String(u&&u.url||u),location.href).pathname}catch(e){}
for(const k in M)if(p===k||p.endsWith(k))return Promise.resolve(new Response(JSON.stringify(fix(JSON.parse(JSON.stringify(M[k])))),{status:200,headers:{'content-type':'application/json'}}));
return of?of(u,o):Promise.reject(new Error('no fetch'))};
try{navigator.sendBeacon=()=>true}catch(e){}
const B=${JSON.stringify(cfg.banner || '')};
if(B)document.addEventListener('DOMContentLoaded',()=>{const d=document.createElement('div');d.textContent=B;d.setAttribute('style','position:relative;z-index:99999;background:#e6002d;color:#fff;font:700 12px/1.5 sans-serif;padding:6px 12px;text-align:center');document.body.prepend(d)});
})();</script>`;

function rewriteHtml(html) {
  // "manga/" や "../" のようなフォルダ指定は、公開先で開けるよう index.html を付ける
  html = html.replace(/(\shref=")([^"]*)"/g, (m, a, v) => {
    if (!v || v.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//') || v.includes("'")) return m;
    const [p, h = ''] = v.split('#');
    if (p === '' ) return m;
    const fixed = p === '.' || p === '..' ? p + '/index.html' : p.endsWith('/') ? p + 'index.html' : p;
    return a + fixed + (h ? '#' + h : '') + '"';
  });
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + SHIM) : SHIM + html;
}

copyTree(SITE, SITE_OUT);
const contentHash = hash.digest('hex').slice(0, 8);

// ---- 2. 版（revision）を決める ------------------------------------------
let revision = 'local-' + contentHash, commit = '';
try {
  commit = execSync('git rev-parse --short HEAD', { cwd: SITE, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const dirty = execSync('git status --porcelain', { cwd: SITE }).toString().split('\n')
    .map(l => l.slice(3).replace(/^"|"$/g, '')).filter(f => f && !f.startsWith('.') && !exclude.has(f.split('/')[0])).length > 0;
  revision = dirty ? `${commit}-wip-${contentHash}` : commit;
} catch { /* git でない場合は内容ハッシュだけ */ }

// ---- 3. 撮影 --------------------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.txt': 'text/plain', '.xml': 'application/xml', '.woff2': 'font/woff2', '.mp4': 'video/mp4' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.join(SITE_OUT, p);
  if (!f.startsWith(SITE_OUT)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = require(execSync('npm root -g').toString().trim() + '/playwright'); }
const browser = await pw.chromium.launch();

async function runSteps(page, steps = []) {
  for (const s of steps) {
    if (s.click) await page.click(s.click, { timeout: 5000 });
    if (s.clickUntil) {
      for (let i = 0; i < (s.max || 30); i++) {
        if (s.until && await page.locator(s.until).count()) break;
        const loc = page.locator(s.clickUntil);
        if (!(await loc.count())) { await page.waitForTimeout(250); continue; }
        await loc.nth(s.pick === 'random' ? Math.floor(Math.random() * await loc.count()) : (s.pick || 0)).click({ timeout: 5000 });
        await page.waitForTimeout(s.delay || 220);
      }
    }
    if (s.type) await page.fill(s.type, s.text || '');
    if (s.waitFor) await page.waitForSelector(s.waitFor, { timeout: s.timeout || 10000 });
    if (s.wait) await page.waitForTimeout(s.wait);
    if (s.scrollTo) await page.locator(s.scrollTo).first().scrollIntoViewIfNeeded();
  }
}

const cards = [];
for (const card of cfg.cards || []) {
  if (only && !only.has(card.id)) continue;
  const out = { id: card.id, page: card.page, title: card.title, summary: card.summary || '', shots: {}, problems: [] };
  for (const [vp, opt] of Object.entries(cfg.viewports || {})) {
    const ctx = await browser.newContext({ viewport: { width: opt.width, height: opt.height }, deviceScaleFactor: opt.deviceScaleFactor || 1, isMobile: !!opt.isMobile, hasTouch: !!opt.hasTouch, locale: 'ja-JP' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('スクリプトの不具合: ' + e.message.split('\n')[0]));
    page.on('console', m => { if (m.type() === 'error') errs.push('エラー表示: ' + m.text().slice(0, 160)); });
    page.on('requestfailed', r => errs.push('読み込めないファイル: ' + r.url().replace(BASE, '')));
    page.on('response', r => { if (r.status() >= 400 && r.url().startsWith(BASE)) errs.push('見つからないファイル: ' + r.url().replace(BASE, '')); });
    try {
      await page.goto(BASE + card.page, { waitUntil: 'networkidle', timeout: 20000 });
      await page.waitForTimeout(600);
      await runSteps(page, card.steps);
      const file = `shots/${card.id}-${vp}.jpg`;
      const shot = { path: path.join(OUT, file), type: 'jpeg', quality: 80 };
      if (card.shot) await page.locator(card.shot).first().screenshot(shot);
      else if (card.steps && card.fullPage !== true) await page.screenshot({ ...shot, fullPage: false });
      else {
        const h = await page.evaluate(() => document.documentElement.scrollHeight);
        await page.screenshot({ ...shot, fullPage: true, clip: { x: 0, y: 0, width: opt.width, height: Math.min(h, cfg.maxShotHeight || 6000) } });
      }
      out.shots[vp] = file;
    } catch (e) {
      errs.push('撮影できませんでした: ' + e.message.split('\n')[0]);
    }
    for (const e of errs) if (!out.problems.includes(`[${vp}] ${e}`)) out.problems.push(`[${vp}] ${e}`);
    await ctx.close();
  }
  cards.push(out);
  console.log(`${out.problems.length ? '!' : '✓'} ${card.id}  ${out.problems.join(' / ')}`);
}
await browser.close();
server.close();

// ---- 4. 確認ページを書き出す ---------------------------------------------
const data = { site: cfg.siteName || path.basename(SITE), revision, commit, builtAt: new Date().toISOString(), cards };
fs.writeFileSync(path.join(OUT, 'cards.json'), JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(HERE, 'deck.html'), 'utf8');
fs.writeFileSync(path.join(OUT, 'index.html'), tpl.replace('/*__DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c')));

const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); e.isDirectory() ? walk(f) : files.push(f); } })(OUT);
fs.writeFileSync(path.join(OUT, 'publish-files.json'), JSON.stringify(files.filter(f => !f.endsWith('publish-files.json')).map(f => ({ as: path.relative(OUT, f).split(path.sep).join('/'), path: f })), null, 1));
console.log(`\n版: ${revision}  カード: ${cards.length}  ファイル: ${files.length}\n出力: ${OUT}`);
