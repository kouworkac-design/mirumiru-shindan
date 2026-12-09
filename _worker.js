// みるみる診断 サーバー処理（Cloudflare Pages の _worker.js として配置）
//
// 役割
//   /api/ads      公開: 診断・結果に合う広告を返す（公開中のみ）
//   /api/e        公開: 計測イベントを受け取る（日別集計に加算）
//   /api/admin/*  管理者のみ: 広告・ASP・AdSense設定・分析
//   /admin/*      管理者のみ: 管理画面の静的ファイル
//   それ以外      静的ファイル（env.ASSETS）
//
// バインディング / 環境変数（Cloudflare の画面で設定）
//   DB                  D1（必須）広告データ
//   STATS               D1（任意）計測データ。未設定なら DB の別テーブルに保存
//   ACCESS_TEAM_DOMAIN  例: yourteam.cloudflareaccess.com
//   ACCESS_AUD          Cloudflare Access アプリの Application Audience (AUD) タグ
//   DEV_ADMIN_BYPASS    ローカル開発専用。"1" かつ localhost からのときだけ認証を省略
//
// 方針
//   - 広告リンクは登録されたURLを一切加工せずに返す（リダイレクトしない）
//   - ASPのログイン情報は扱わない。保存するのは広告の公開情報だけ
//   - 計測は IP を保存しない。日替わりの鍵でハッシュした値を重複判定に2日だけ使う

const JSON_HDR = { 'content-type': 'application/json; charset=utf-8' };
const METRICS = ['view', 'start', 'complete', 'result', 'imp', 'click'];
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|curl|wget|python|httpclient/i;

// 初期のASP一覧。管理画面から追加・編集できる（DBに保存）
const DEFAULT_ASPS = [
  { id: 'a8', name: 'A8.net', link_domains: ['a8.net'], image_domains: ['a8.net', 'rakuten.co.jp', 'r10s.jp'], note: '' },
  { id: 'moshimo', name: 'もしもアフィリエイト', link_domains: ['moshimo.com'], image_domains: ['moshimo.com'], note: '' },
  { id: 'afb', name: 'afb', link_domains: ['afi-b.com'], image_domains: ['afi-b.com'], note: '' },
  { id: 'accesstrade', name: 'アクセストレード', link_domains: ['accesstrade.net'], image_domains: ['accesstrade.net'], note: '' },
  { id: 'valuecommerce', name: 'バリューコマース', link_domains: ['valuecommerce.com'], image_domains: ['valuecommerce.com', 'valuecommerce.ne.jp'], note: '' },
  { id: 'amazon', name: 'Amazonアソシエイト', link_domains: ['amazon.co.jp', 'amzn.to', 'amzn.asia'], image_domains: ['media-amazon.com', 'ssl-images-amazon.com', 'amazon-adsystem.com'], note: '画像はSiteStripe等の公式機能で取得したものを使用' },
];

// ---------------------------------------------------------------- スキーマ
const SCHEMA_ADS = [
  `CREATE TABLE IF NOT EXISTS asps (id TEXT PRIMARY KEY, name TEXT NOT NULL, link_domains TEXT NOT NULL, image_domains TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS ads (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, asp TEXT NOT NULL, url TEXT NOT NULL, image_url TEXT NOT NULL DEFAULT '', pixel_url TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', intro TEXT NOT NULL DEFAULT '', genres TEXT NOT NULL DEFAULT '[]', published INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ad_targets (ad_id INTEGER NOT NULL, diag TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (ad_id, diag, result))`,
  `CREATE INDEX IF NOT EXISTS ad_targets_dr ON ad_targets (diag, result)`,
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];
const SCHEMA_STATS = [
  // 日別集計。diag/result/asp は該当なしなら ''、ad_id は 0
  `CREATE TABLE IF NOT EXISTS stats_daily (day TEXT NOT NULL, diag TEXT NOT NULL, result TEXT NOT NULL, ad_id INTEGER NOT NULL, asp TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, diag, result, ad_id, asp, metric))`,
  `CREATE INDEX IF NOT EXISTS stats_daily_metric_day ON stats_daily (metric, day)`,
  // 重複判定用（ハッシュ値のみ・期限つき）
  `CREATE TABLE IF NOT EXISTS dedupe (k TEXT PRIMARY KEY, exp INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rate (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stats_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];

let ready = null;
async function ensureSchema(env) {
  if (!ready) ready = (async () => {
    await env.DB.batch(SCHEMA_ADS.map(s => env.DB.prepare(s)));
    const S = statsDb(env);
    await S.batch(SCHEMA_STATS.map(s => S.prepare(s)));
    const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM asps').first();
    if (!c.c) {
      await env.DB.batch(DEFAULT_ASPS.map(a => env.DB.prepare(
        'INSERT INTO asps (id, name, link_domains, image_domains, note, enabled) VALUES (?, ?, ?, ?, ?, 1)'
      ).bind(a.id, a.name, JSON.stringify(a.link_domains), JSON.stringify(a.image_domains), a.note)));
    }
  })().catch(e => { ready = null; throw e; });
  return ready;
}
const statsDb = env => env.STATS || env.DB;

// ---------------------------------------------------------------- 入口
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/ads') return await apiAds(request, env, ctx, url);
      if (p === '/api/e') return await apiEvent(request, env, ctx);
      if (p.startsWith('/api/admin/')) {
        const who = await requireAdmin(request, env, url);
        if (!who) return json({ error: 'forbidden' }, 403);
        const res = await apiAdmin(request, env, url, who);
        if (request.method !== 'GET' && res.status < 300) await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('ver', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1").run();
        return res;
      }
      if (p === '/admin' || p.startsWith('/admin/')) {
        const who = await requireAdmin(request, env, url);
        if (!who) return new Response('403 Forbidden', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        const res = await env.ASSETS.fetch(request);
        const h = new Headers(res.headers);
        h.set('content-security-policy', "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        h.set('x-frame-options', 'DENY');
        h.set('cache-control', 'no-store');
        h.set('x-robots-tag', 'noindex');
        return new Response(res.body, { status: res.status, headers: h });
      }
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e);
      return json({ error: 'server error' }, 500);
    }
  },
};

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...JSON_HDR, ...extra } });
}

// ---------------------------------------------------------------- 時刻（日本時間で集計）
const jstDay = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------- URL検証
function hostOk(host, domains) {
  host = host.toLowerCase();
  return domains.some(d => host === d || host.endsWith('.' + d));
}
export function checkUrl(raw, domains, { allowEmpty = false } = {}) {
  if (raw == null || raw === '') return allowEmpty ? { ok: true, url: '' } : { ok: false, msg: 'URLが空です' };
  if (typeof raw !== 'string' || raw.length > 2048) return { ok: false, msg: 'URLが長すぎます' };
  if (/[\s<>"'`\\]/.test(raw) || /[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, msg: 'URLに使えない文字が含まれています' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, msg: 'URLの形式が正しくありません' }; }
  if (u.protocol !== 'https:') return { ok: false, msg: 'https:// で始まるURLだけ登録できます' };
  if (u.username || u.password) return { ok: false, msg: 'ユーザー名やパスワードを含むURLは登録できません' };
  if (!hostOk(u.hostname, domains)) return { ok: false, msg: 'このASPで許可されていないドメインです（' + u.hostname + '）' };
  // 登録された文字列をそのまま返す（正規化による改変をしない）
  return { ok: true, url: raw };
}

// ---------------------------------------------------------------- 公開: 広告取得
async function apiAds(request, env, ctx, url) {
  if (request.method !== 'GET') return json({ error: 'method' }, 405);
  const d = url.searchParams.get('d') || '';
  const r = url.searchParams.get('r') || '';
  if (!KEY_RE.test(d) || (r && !KEY_RE.test(r))) return json({ error: 'bad params' }, 400);

  await ensureSchema(env);
  // 管理画面で変更があるたびに ver が上がるので、キャッシュはすぐ切り替わる
  const ver = await env.DB.prepare("SELECT v FROM settings WHERE k = 'ver'").first();
  const cache = caches.default;
  const ckey = new Request(url.origin + '/api/ads?d=' + d + '&r=' + r + '&v=' + (ver ? ver.v : '0'));
  const hit = await cache.match(ckey);
  if (hit) return hit;

  // ジャンルはビルド時のカタログから（静的ファイル）
  let genres = [];
  try {
    const cat = await (await env.ASSETS.fetch(new Request(url.origin + '/catalog.json'))).json();
    const dg = (cat.diagnoses || []).find(x => x.key === d);
    genres = dg ? dg.genres || [] : [];
  } catch { /* カタログが無くても動く */ }

  const rows = (await env.DB.prepare(
    `SELECT a.*, t.diag AS t_diag, t.result AS t_result FROM ads a
       LEFT JOIN ad_targets t ON t.ad_id = a.id AND t.diag = ? AND (t.result = ? OR t.result = '*')
     WHERE a.published = 1 ORDER BY a.sort ASC, a.id ASC`
  ).bind(d, r || '-').all()).results;

  const aspRows = (await env.DB.prepare('SELECT id, name, enabled, link_domains, image_domains FROM asps').all()).results;
  const asps = Object.fromEntries(aspRows.map(a => [a.id, a]));
  const targeted = new Set((await env.DB.prepare('SELECT DISTINCT ad_id FROM ad_targets').all()).results.map(x => x.ad_id));

  // 段階: 1=この結果専用, 2=この診断全体, 3=同じジャンル
  const seen = new Map();
  for (const a of rows) {
    const asp = asps[a.asp];
    if (!asp || !asp.enabled) continue;
    // 表示時にも再検証（ドメイン設定を後から外した場合に備える）
    if (!checkUrl(a.url, JSON.parse(asp.link_domains)).ok) continue;
    let tier = 0;
    if (a.t_diag && a.t_result === r && r) tier = 1;
    else if (a.t_diag && a.t_result === '*') tier = 2;
    else {
      const g = safeArr(a.genres);
      // ジャンル一致は「どの診断にも個別指定されていない広告」に限る
      if (g.length && g.some(x => genres.includes(x)) && !targeted.has(a.id)) tier = 3;
    }
    if (!tier) continue;
    const prev = seen.get(a.id);
    if (prev && prev.tier <= tier) continue;
    const img = checkUrl(a.image_url, JSON.parse(asp.image_domains), { allowEmpty: true });
    const px = checkUrl(a.pixel_url, JSON.parse(asp.link_domains).concat(JSON.parse(asp.image_domains)), { allowEmpty: true });
    seen.set(a.id, {
      tier, id: a.id, asp: a.asp, asp_name: asp.name, name: a.name, url: a.url,
      image: img.ok ? img.url : '', pixel: px.ok ? px.url : '',
      description: a.description, intro: a.intro, sort: a.sort,
    });
  }
  // 一番近い段だけを表示（専用があれば専用だけ）。同じ段の中は表示順→登録順
  const list = [...seen.values()];
  const best = list.length ? Math.min(...list.map(x => x.tier)) : 0;
  const ads = list.filter(x => x.tier === best).sort((x, y) => x.sort - y.sort || x.id - y.id).slice(0, 10)
    .map(({ tier, sort, ...rest }) => rest);

  const s = await env.DB.prepare("SELECT v FROM settings WHERE k = 'adsense'").first();
  let adsense = null;
  if (s) { try { const v = JSON.parse(s.v); if (v.enabled && v.client) adsense = { client: v.client, slots: v.slots || {} }; } catch { } }

  const res = json({ ads, adsense }, 200, { 'cache-control': 'public, max-age=60' });
  ctx.waitUntil(cache.put(ckey, res.clone()));
  return res;
}
const safeArr = s => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };

// ---------------------------------------------------------------- 公開: 計測
async function apiEvent(request, env, ctx) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const ua = request.headers.get('user-agent') || '';
  // 計測はブラウザの sendBeacon で送られるため、ここで処理を終えてから応答してもページは待たない。
  // （応答後の後回し処理だと、送信元が閉じたときに取りこぼすことがある）
  const body = await request.text();
  if (body.length > 4000 || BOT_RE.test(ua)) return new Response(null, { status: 204 });
  try { await recordEvents(request, env, body, ua); } catch (e) { console.error('event', e); }
  return new Response(null, { status: 204 });
}

async function recordEvents(request, env, body, ua) {
  let list;
  try { list = JSON.parse(body); } catch { return; }
  if (!Array.isArray(list)) list = [list];
  list = list.slice(0, 10);
  await ensureSchema(env);
  const S = statsDb(env);
  const day = jstDay();
  const ip = request.headers.get('cf-connecting-ip') || '';
  const visitor = await visitorHash(env, day, ip, ua);
  const now = Math.floor(Date.now() / 1000);

  const asps = new Set((await env.DB.prepare('SELECT id FROM asps').all()).results.map(x => x.id));
  const adAsp = new Map();
  const stmts = [];
  for (const e of list) {
    if (!e || !METRICS.includes(e.t)) continue;
    const d = typeof e.d === 'string' && KEY_RE.test(e.d) ? e.d : '';
    if (!d) continue;
    const r = typeof e.r === 'string' && KEY_RE.test(e.r) ? e.r : '';
    let ad = 0, asp = '';
    if (e.t === 'imp' || e.t === 'click') {
      ad = Number.isInteger(e.a) && e.a > 0 ? e.a : 0;
      if (!ad) continue;
      if (!adAsp.has(ad)) adAsp.set(ad, await env.DB.prepare('SELECT asp FROM ads WHERE id = ?').bind(ad).first());
      const row = adAsp.get(ad);
      if (!row || !asps.has(row.asp)) continue;  // 存在しない広告は数えない
      asp = row.asp;
    }
    // 重複・水増しの抑制ルール（秒）。同じ人が同じ広告を30分以内に何度押しても1クリック（表示と同じ単位にしてCTRを正しく保つ）
    const win = { view: 1800, start: 60, complete: 60, result: 600, imp: 1800, click: 1800 }[e.t];
    const dk = await sha(visitor + '|' + e.t + '|' + d + '|' + r + '|' + ad);
    const ins = await S.prepare('INSERT INTO dedupe (k, exp) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET exp = excluded.exp WHERE dedupe.exp < ? RETURNING k')
      .bind(dk, now + win, now).first();
    if (!ins) continue;  // 同じ人の短時間の重複は数えない
    // 1人1日あたりのクリック上限
    if (e.t === 'click') {
      const ck = await sha(visitor + '|clicks|' + day);
      const c = await S.prepare('INSERT INTO rate (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n')
        .bind(ck, now + 172800).first();
      if (c && c.n > 20) continue;
    }
    stmts.push(S.prepare(
      'INSERT INTO stats_daily (day, diag, result, ad_id, asp, metric, n) VALUES (?, ?, ?, ?, ?, ?, 1) ' +
      'ON CONFLICT(day, diag, result, ad_id, asp, metric) DO UPDATE SET n = n + 1'
    ).bind(day, d, r, ad, asp, e.t));
  }
  if (stmts.length) await S.batch(stmts);
  // 期限切れの重複判定データを時々掃除（個人に結びつく値を長く残さない）
  if (Math.random() < 0.02) await S.batch([
    S.prepare('DELETE FROM dedupe WHERE exp < ?').bind(now),
    S.prepare('DELETE FROM rate WHERE exp < ?').bind(now),
  ]);
}

async function visitorHash(env, day, ip, ua) {
  const S = statsDb(env);
  let salt = await S.prepare("SELECT v FROM stats_meta WHERE k = 'salt'").first();
  if (!salt) {
    const v = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
    await S.prepare("INSERT OR IGNORE INTO stats_meta (k, v) VALUES ('salt', ?)").bind(v).run();
    salt = await S.prepare("SELECT v FROM stats_meta WHERE k = 'salt'").first();
  }
  return sha(salt.v + '|' + day + '|' + ip + '|' + ua);
}
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 16).map(x => x.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- 管理者認証（Cloudflare Access）
const certCache = { at: 0, keys: null };
async function requireAdmin(request, env, url) {
  if (env.DEV_ADMIN_BYPASS === '1' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return 'dev@localhost';
  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD;
  if (!team || !aud) return null;  // 設定されていなければ誰も入れない（安全側）
  const token = request.headers.get('cf-access-jwt-assertion') || cookie(request, 'CF_Authorization');
  if (!token) return null;
  try {
    const [h, p, s] = token.split('.');
    const header = JSON.parse(b64urlText(h));
    const payload = JSON.parse(b64urlText(p));
    if (header.alg !== 'RS256') return null;
    const now = Date.now() / 1000;
    if (!(payload.exp > now) || (payload.nbf && payload.nbf > now + 60)) return null;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return null;
    if (payload.iss !== 'https://' + team) return null;
    const key = await accessKey(team, header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(h + '.' + p));
    return ok ? (payload.email || 'admin') : null;
  } catch { return null; }
}
async function accessKey(team, kid) {
  if (!certCache.keys || Date.now() - certCache.at > 3600e3) {
    const r = await fetch('https://' + team + '/cdn-cgi/access/certs');
    const j = await r.json();
    certCache.keys = {};
    for (const k of j.keys || []) certCache.keys[k.kid] = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    certCache.at = Date.now();
  }
  return certCache.keys[kid];
}
function cookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
const b64urlBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64urlText = s => new TextDecoder().decode(b64urlBytes(s));

// ---------------------------------------------------------------- 管理API
async function apiAdmin(request, env, url, who) {
  const m = request.method;
  if (m !== 'GET') {
    // 別サイトからの送信（CSRF）を拒否
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'bad origin' }, 403);
    // データを送る操作は JSON に限る（フォーム送信による CSRF を防ぐ）。DELETE は他サイトから送れないため本文なしで可
    if (m !== 'DELETE' && !(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'json only' }, 415);
  }
  await ensureSchema(env);
  const parts = url.pathname.replace(/^\/api\/admin\//, '').split('/');
  const body = m === 'GET' || m === 'DELETE' ? null : await request.json().catch(() => null);

  if (parts[0] === 'me') return json({ email: who });
  if (parts[0] === 'asps') {
    if (m === 'GET') return json({ asps: (await env.DB.prepare('SELECT * FROM asps ORDER BY rowid').all()).results.map(aspOut) });
    if (m === 'PUT') return saveAsp(env, body);
  }
  if (parts[0] === 'ads') {
    const id = parts[1] ? parseInt(parts[1], 10) : 0;
    if (parts[1] === 'reorder' && m === 'POST') return reorder(env, body);
    if (parts[1] === 'import' && m === 'POST') return importAds(env, body);
    if (!id && m === 'GET') return listAds(env);
    if (!id && m === 'POST') return saveAd(env, null, body);
    if (id && m === 'PUT') return saveAd(env, id, body);
    if (id && m === 'PATCH') return patchAd(env, id, body);
    if (id && m === 'DELETE') return deleteAd(env, id);
  }
  if (parts[0] === 'settings' && parts[1] === 'adsense') {
    if (m === 'GET') { const s = await env.DB.prepare("SELECT v FROM settings WHERE k = 'adsense'").first(); return json(s ? JSON.parse(s.v) : { enabled: false, client: '', slots: {} }); }
    if (m === 'PUT') return saveAdsense(env, body);
  }
  if (parts[0] === 'stats' && m === 'GET') return stats(env, url);
  return json({ error: 'not found' }, 404);
}

const aspOut = a => ({ ...a, link_domains: safeArr(a.link_domains), image_domains: safeArr(a.image_domains), enabled: !!a.enabled });
const str = (v, max) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

async function saveAsp(env, b) {
  if (!b) return json({ error: '入力が読めません' }, 400);
  const id = str(b.id, 32).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) return json({ error: 'ASPのIDは半角英小文字・数字・-_ で入力してください' }, 400);
  const name = str(b.name, 60);
  if (!name) return json({ error: 'ASP名を入力してください' }, 400);
  const dom = list => (Array.isArray(list) ? list : []).map(x => str(x, 253).toLowerCase()).filter(Boolean);
  const ld = dom(b.link_domains), idm = dom(b.image_domains);
  for (const d of ld.concat(idm)) if (!DOMAIN_RE.test(d)) return json({ error: 'ドメインの形式が正しくありません: ' + d }, 400);
  if (!ld.length) return json({ error: 'リンクのドメインを1つ以上入力してください' }, 400);
  await env.DB.prepare(
    'INSERT INTO asps (id, name, link_domains, image_domains, note, enabled) VALUES (?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET name = excluded.name, link_domains = excluded.link_domains, image_domains = excluded.image_domains, note = excluded.note, enabled = excluded.enabled'
  ).bind(id, name, JSON.stringify(ld), JSON.stringify(idm), str(b.note, 300), b.enabled === false ? 0 : 1).run();
  return json({ ok: true });
}

async function listAds(env) {
  const ads = (await env.DB.prepare('SELECT * FROM ads ORDER BY sort ASC, id ASC').all()).results;
  const t = (await env.DB.prepare('SELECT * FROM ad_targets').all()).results;
  const by = {};
  for (const x of t) (by[x.ad_id] = by[x.ad_id] || []).push({ diag: x.diag, result: x.result });
  return json({ ads: ads.map(a => ({ ...a, published: !!a.published, genres: safeArr(a.genres), targets: by[a.id] || [] })) });
}

async function validateAd(env, b) {
  if (!b) return { error: '入力が読めません' };
  const asp = await env.DB.prepare('SELECT * FROM asps WHERE id = ?').bind(str(b.asp, 32)).first();
  if (!asp) return { error: 'ASPを選んでください' };
  const ld = safeArr(asp.link_domains), idm = safeArr(asp.image_domains);
  const name = str(b.name, 100);
  if (!name) return { error: '広告名を入力してください' };
  const u = checkUrl(typeof b.url === 'string' ? b.url.trim() : b.url, ld);
  if (!u.ok) return { error: '広告リンクURL: ' + u.msg };
  const img = checkUrl(typeof b.image_url === 'string' ? b.image_url.trim() : '', idm, { allowEmpty: true });
  if (!img.ok) return { error: '広告画像URL: ' + img.msg };
  const px = checkUrl(typeof b.pixel_url === 'string' ? b.pixel_url.trim() : '', ld.concat(idm), { allowEmpty: true });
  if (!px.ok) return { error: '計測用画像URL: ' + px.msg };
  const genres = (Array.isArray(b.genres) ? b.genres : []).map(g => str(g, 30)).filter(Boolean).slice(0, 20);
  const targets = [];
  for (const t of Array.isArray(b.targets) ? b.targets.slice(0, 500) : []) {
    const d = str(t && t.diag, 64), r = str(t && t.result, 64) || '*';
    if (!KEY_RE.test(d) || (r !== '*' && !KEY_RE.test(r))) return { error: '対象の診断・結果の指定が正しくありません' };
    targets.push({ diag: d, result: r });
  }
  return {
    v: {
      name, asp: asp.id, url: u.url, image_url: img.url, pixel_url: px.url,
      description: str(b.description, 300), intro: str(b.intro, 300),
      genres: JSON.stringify([...new Set(genres)]), published: b.published ? 1 : 0,
      sort: Number.isFinite(+b.sort) ? Math.max(-1e6, Math.min(1e6, Math.trunc(+b.sort))) : 0,
    }, targets,
  };
}

async function saveAd(env, id, b) {
  const r = await validateAd(env, b);
  if (r.error) return json({ error: r.error }, 400);
  const v = r.v, now = nowIso();
  if (id) {
    const ex = await env.DB.prepare('SELECT id FROM ads WHERE id = ?').bind(id).first();
    if (!ex) return json({ error: '広告が見つかりません' }, 404);
    await env.DB.prepare('UPDATE ads SET name=?, asp=?, url=?, image_url=?, pixel_url=?, description=?, intro=?, genres=?, published=?, sort=?, updated_at=? WHERE id=?')
      .bind(v.name, v.asp, v.url, v.image_url, v.pixel_url, v.description, v.intro, v.genres, v.published, v.sort, now, id).run();
  } else {
    if (!Number.isFinite(+b.sort)) {
      const mx = await env.DB.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM ads').first();
      v.sort = mx.m + 10;
    }
    const ins = await env.DB.prepare('INSERT INTO ads (name, asp, url, image_url, pixel_url, description, intro, genres, published, sort, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id')
      .bind(v.name, v.asp, v.url, v.image_url, v.pixel_url, v.description, v.intro, v.genres, v.published, v.sort, now, now).first();
    id = ins.id;
  }
  const st = [env.DB.prepare('DELETE FROM ad_targets WHERE ad_id = ?').bind(id)];
  for (const t of r.targets) st.push(env.DB.prepare('INSERT OR IGNORE INTO ad_targets (ad_id, diag, result) VALUES (?, ?, ?)').bind(id, t.diag, t.result));
  await env.DB.batch(st);
  return json({ ok: true, id });
}

async function patchAd(env, id, b) {
  if (!b || typeof b.published !== 'boolean') return json({ error: 'bad' }, 400);
  const r = await env.DB.prepare('UPDATE ads SET published = ?, updated_at = ? WHERE id = ?').bind(b.published ? 1 : 0, nowIso(), id).run();
  return r.meta.changes ? json({ ok: true }) : json({ error: '広告が見つかりません' }, 404);
}

async function deleteAd(env, id) {
  // 計測データ（stats_daily）は残す。広告データだけ消す
  await env.DB.batch([
    env.DB.prepare('DELETE FROM ad_targets WHERE ad_id = ?').bind(id),
    env.DB.prepare('DELETE FROM ads WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

async function reorder(env, b) {
  const ids = b && Array.isArray(b.ids) ? b.ids.filter(x => Number.isInteger(x) && x > 0).slice(0, 5000) : [];
  if (!ids.length) return json({ error: 'bad' }, 400);
  const st = ids.map((id, i) => env.DB.prepare('UPDATE ads SET sort = ? WHERE id = ?').bind((i + 1) * 10, id));
  for (let i = 0; i < st.length; i += 90) await env.DB.batch(st.slice(i, i + 90));
  return json({ ok: true });
}

async function importAds(env, b) {
  const rows = b && Array.isArray(b.rows) ? b.rows.slice(0, 2000) : [];
  const errors = [];
  let ok = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = await validateAd(env, rows[i]);
    if (r.error) { errors.push({ row: i + 2, error: r.error }); continue; }
  }
  if (errors.length) return json({ error: '取り込みを中止しました（エラーのある行があります）', errors }, 400);
  for (const row of rows) {
    const id = Number.isInteger(row.id) && row.id > 0 ? row.id : null;
    const ex = id ? await env.DB.prepare('SELECT id FROM ads WHERE id = ?').bind(id).first() : null;
    const res = await saveAd(env, ex ? id : null, row);
    if (res.status === 200) ok++;
  }
  return json({ ok: true, count: ok });
}

async function saveAdsense(env, b) {
  if (!b) return json({ error: 'bad' }, 400);
  const client = str(b.client, 40);
  if (client && !/^ca-pub-\d{10,20}$/.test(client)) return json({ error: 'サイト運営者IDは ca-pub-数字 の形式です' }, 400);
  const slots = {};
  for (const k of ['result', 'top']) {
    const s = str(b.slots && b.slots[k], 20);
    if (s && !/^\d{6,20}$/.test(s)) return json({ error: '広告ユニットIDは数字です' }, 400);
    if (s) slots[k] = s;
  }
  const v = { enabled: !!b.enabled && !!client, client, slots };
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('adsense', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(v)).run();
  return json({ ok: true, ...v });
}

// ---------------------------------------------------------------- 分析
function rangeOf(name) {
  const today = jstDay();
  const t = new Date(today + 'T00:00:00Z');
  const add = (n) => new Date(t.getTime() + n * 86400e3).toISOString().slice(0, 10);
  const ym = today.slice(0, 7);
  switch (name) {
    case 'today': return [today, today];
    case '7d': return [add(-6), today];
    case '30d': return [add(-29), today];
    case 'month': return [ym + '-01', today];
    case 'lastmonth': {
      const first = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1));
      const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 0));
      return [first.toISOString().slice(0, 10), last.toISOString().slice(0, 10)];
    }
    default: return ['0000-01-01', today];
  }
}

async function stats(env, url) {
  const range = url.searchParams.get('range') || '30d';
  const [from, to] = rangeOf(range);
  const S = statsDb(env);
  const q = (sql, ...a) => S.prepare(sql).bind(from, to, ...a).all().then(r => r.results);
  const W = 'day >= ?1 AND day <= ?2';

  const [totals, byDiag, byAd, byAsp, byResult, daily, monthly] = await Promise.all([
    q(`SELECT metric, SUM(n) AS n FROM stats_daily WHERE ${W} GROUP BY metric`),
    q(`SELECT diag, metric, SUM(n) AS n FROM stats_daily WHERE ${W} GROUP BY diag, metric`),
    q(`SELECT ad_id, asp, metric, SUM(n) AS n FROM stats_daily WHERE ${W} AND ad_id > 0 GROUP BY ad_id, asp, metric`),
    q(`SELECT asp, metric, SUM(n) AS n FROM stats_daily WHERE ${W} AND asp != '' GROUP BY asp, metric`),
    q(`SELECT diag, result, metric, SUM(n) AS n FROM stats_daily WHERE ${W} AND result != '' AND metric IN ('result','click','imp') GROUP BY diag, result, metric`),
    q(`SELECT day, metric, SUM(n) AS n FROM stats_daily WHERE ${W} GROUP BY day, metric ORDER BY day`),
    q(`SELECT substr(day, 1, 7) AS month, metric, SUM(n) AS n FROM stats_daily WHERE ${W} GROUP BY month, metric ORDER BY month`),
  ]);
  const ads = (await env.DB.prepare('SELECT id, name, asp FROM ads').all()).results;
  const asps = (await env.DB.prepare('SELECT id, name FROM asps').all()).results;
  return json({
    range, from, to,
    note: 'ここで数えているのは自サイト内のクリック数です。成果の発生・承認・確定は各ASPの管理画面で確認してください。',
    totals, byDiag, byAd, byAsp, byResult, daily, monthly,
    adNames: Object.fromEntries(ads.map(a => [a.id, a.name])),
    aspNames: Object.fromEntries(asps.map(a => [a.id, a.name])),
  });
}
