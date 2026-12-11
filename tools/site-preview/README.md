# サイトプレビュー（クラウド版 ReviewDeck）

PC で `build.py` → `tools/preview.py` → `preview\` を開いていた確認作業を、クラウドの Claude Code セッションだけで行うための仕組みです。
[ReviewDeck](https://github.com/OMrice8383/reviewdeck) の「カードをスワイプして OK / 直して を返す」流れを参考にしています。
サーバーを常駐させる代わりに、確認ページを claude.ai の非公開ページ（artifact）として公開し、スマホの Claude アプリから開きます。

## 流れ

1. クラウドセッションで Claude に「プレビューして」と頼む
2. Claude が `node tools/site-preview/build.mjs` を実行
   - サイトを `.preview-out/site/` に複製（`_worker.js`・`admin/`・`tools/` などは除外）
   - `/api/ads` などの API を、`config.json` の `mocks`（見本の広告）に差し替え
   - 各カードをスマホ（390px）と PC（1280px）で撮影し、エラーや読めないファイルを自動チェック
   - スワイプ確認ページ `.preview-out/index.html` を作成
3. Claude が `.preview-out/publish-files.json` のファイルを、`artifact.json` の slug に再公開（`mode: "replace"`）
   → いつも同じ URL で最新版が見られる
4. スマホで開いて、カードを右へ払う＝OK、左へ払う＝直して（コメント・★お手本も付けられる）。
   「サイトを触る」タブでは、実際のページをスマホ幅・PC幅で操作できる
5. Claude に「レビュー結果を見て」と頼むと、Claude が保存された判定を読んで修正する

## 判定データ

artifact のデータベース `reviews` コレクションに、カード1枚につき1件保存されます。

| 項目 | 内容 |
|---|---|
| `card` / `title` / `page` | どのカードか |
| `revision` | どの版を見て判定したか（git のコミット。未コミットの変更があると `<commit>-wip-<内容ハッシュ>`） |
| `verdict` | `like`（OK）/ `bad`（直して）/ `later`（あとで） |
| `comment` | コメント |
| `reference` | ★ 他のページもこの感じに揃えて |
| `handled` | Claude が対応したら `true` にする |

ReviewDeck と同じく、判定は版（revision）に結び付きます。新しい版を公開すると、カードは未確認に戻ります。

## カードの追加

`config.json` の `cards` に追加します。

```json
{ "id": "buki-result", "page": "saikyo-buki/index.html", "title": "武器診断：結果画面",
  "summary": "スマホで見る人向けの平易な説明",
  "steps": [ { "click": "#go" }, { "clickUntil": "#chs .ch", "until": "#res:not([hidden])", "max": 40 }, { "wait": 1500 } ],
  "shot": "#res" }
```

- `steps`: `click`（押す）/ `clickUntil` + `until`（条件を満たすまで押し続ける。`pick: "random"` で選択肢をランダムに）/ `type` + `text` / `waitFor` / `wait`（ミリ秒）/ `scrollTo`
- `shot`: その要素だけを撮影。指定がなければページ全体（最大 `maxShotHeight` px、既定 6000）

## 注意

- このリポジトリは Cloudflare Pages がフォルダ全体（`.`）を公開する設定なので、`tools/` もサイト上から読める状態になります（秘密情報は入れていません）。気になる場合は、公開用ファイルをサブフォルダに移すか、このツールを別リポジトリに移してください。
- 確認ページは最初は持ち主（あなた）だけが見られます。他の人に見せる場合は claude.ai のページの「共有」から。
- 撮影には実行環境に入っている Playwright と Chromium を使います（追加インストール不要）。
