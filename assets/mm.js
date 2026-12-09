/* みるみる診断 共通スクリプト（各診断ページで読み込む）
 * - 診断エンジンからの通知（MM('start'|'complete'|'result')）を受けて計測を送る
 * - 結果に合う広告を /api/ads から取得して表示する（登録が無ければ何も出さない）
 * - 広告リンクは登録されたURLをそのまま使う。クリックの計測はリンクとは別に裏で送る
 * 計測は sendBeacon でまとめて送るため、表示や操作を待たせない。
 */
(() => {
  'use strict';
  const meta = document.querySelector('meta[name="mm-diag"]');
  const DIAG = meta ? meta.content : '';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(DIAG)) return;

  // ---- 計測の送信（まとめて・非同期） ---------------------------------
  let queue = [], timer = 0;
  const flush = () => {
    timer = 0;
    if (!queue.length) return;
    const body = JSON.stringify(queue.splice(0, 10));
    try {
      if (!(navigator.sendBeacon && navigator.sendBeacon('/api/e', new Blob([body], { type: 'text/plain' }))))
        fetch('/api/e', { method: 'POST', body, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => {});
    } catch (e) { /* 計測の失敗で画面を止めない */ }
    if (queue.length) timer = setTimeout(flush, 300);
  };
  const track = (t, extra) => {
    queue.push(Object.assign({ t, d: DIAG }, extra || {}));
    if (t === 'click') { clearTimeout(timer); flush(); }  // クリックは即送信（ページ移動前に）
    else if (!timer) timer = setTimeout(flush, 800);
  };
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  track('view');
  const on = e => {
    if (!e || typeof e.r !== 'undefined' && e.r !== null && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.r)) return;
    if (e.t === 'start') track('start');
    else if (e.t === 'complete') track('complete', { r: e.r });
    else if (e.t === 'result' && e.r) { track('result', { r: e.r }); loadAds(e.r); }
  };


  // ---- 広告の取得と表示 -------------------------------------------------
  const cache = {};
  let seq = 0;
  async function loadAds(r) {
    const my = ++seq;
    const box = document.getElementById('mm-ads');
    const sense = document.getElementById('mm-adsense-result');
    if (box) { box.hidden = true; box.textContent = ''; }
    let data = cache[r];
    if (!data) {
      try {
        const res = await fetch('/api/ads?d=' + encodeURIComponent(DIAG) + '&r=' + encodeURIComponent(r));
        if (!res.ok) return;
        data = cache[r] = await res.json();
      } catch (e) { return; }
    }
    if (my !== seq) return;  // 別の結果に切り替わっていたら描かない
    if (box) renderAds(box, data.ads || [], r);
    if (sense) renderAdSense(sense, data.adsense);
  }

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };

  function renderAds(box, ads, r) {
    if (!ads.length) { box.hidden = true; return; }  // 未登録なら広告エリアごと出さない
    const head = el('div', 'mm-head');
    head.append(el('span', 'mm-pr', 'PR'), el('h3', '', 'この結果のあなたにおすすめ'));
    const list = el('div', 'mm-list');
    for (const ad of ads) {
      const a = el('a', 'mm-ad');
      a.href = ad.url;  // 登録URLをそのまま（改変しない）
      a.target = '_blank';
      a.rel = 'nofollow sponsored noopener';
      if (ad.image) {
        const img = el('img', 'mm-img');
        img.src = ad.image; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
        img.onerror = () => img.remove();
        a.append(img);
      }
      const tx = el('span', 'mm-tx');
      tx.append(el('span', 'mm-tag', 'PR'));
      tx.append(el('b', 'mm-name', ad.name));
      if (ad.intro) tx.append(el('span', 'mm-intro', ad.intro));
      if (ad.description) tx.append(el('span', 'mm-desc', ad.description));
      tx.append(el('span', 'mm-btn', '詳しく見る'));
      a.append(tx);
      const onClick = () => track('click', { r, a: ad.id });
      a.addEventListener('click', onClick);
      a.addEventListener('auxclick', ev => { if (ev.button === 1) onClick(); });
      a.dataset.ad = ad.id;
      a.dataset.pixel = ad.pixel || '';
      list.append(a);
    }
    box.append(head, list, el('p', 'mm-note', '広告リンクから商品を購入すると、当サイトに紹介料が支払われることがあります。'));
    box.hidden = false;
    // 画面に入った広告だけ「表示」として数える（CTRの分母）。ASP指定の計測画像もこのとき読み込む
    const seen = new Set();
    const io = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const id = +en.target.dataset.ad;
        if (seen.has(id)) continue;
        seen.add(id); io.unobserve(en.target);
        track('imp', { r, a: id });
        const px = en.target.dataset.pixel;
        if (px) { const i = new Image(1, 1); i.src = px; i.alt = ''; i.className = 'mm-px'; en.target.append(i); }
      }
    }, { threshold: 0.5 }) : null;
    list.querySelectorAll('.mm-ad').forEach(n => io ? io.observe(n) : track('imp', { r, a: +n.dataset.ad }));
  }

  // ---- Google AdSense（公式タグの形で出すだけ。設定が無ければ非表示） ----------
  let adsenseLoaded = false;
  function renderAdSense(box, cfg) {
    box.textContent = '';
    if (!cfg || !/^ca-pub-\d{10,20}$/.test(cfg.client || '') || !/^\d{6,20}$/.test((cfg.slots || {}).result || '')) { box.hidden = true; return; }
    if (!adsenseLoaded) {
      const s = document.createElement('script');
      s.async = true; s.crossOrigin = 'anonymous';
      s.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + cfg.client;
      document.head.append(s); adsenseLoaded = true;
    }
    box.append(el('p', 'mm-sense-label', 'スポンサーリンク'));
    const ins = el('ins', 'adsbygoogle');
    ins.style.display = 'block';
    ins.setAttribute('data-ad-client', cfg.client);
    ins.setAttribute('data-ad-slot', cfg.slots.result);
    ins.setAttribute('data-ad-format', 'auto');
    ins.setAttribute('data-full-width-responsive', 'true');
    box.append(ins);
    box.hidden = false;
    try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch (e) { }
  }

  // 読み込み前にたまった通知（共有リンクから直接結果を開いた場合など）を処理してから、以降は直接受け取る
  const pending = window.__mmq || [];
  window.__mmOn = on;
  pending.splice(0).forEach(on);
})();
