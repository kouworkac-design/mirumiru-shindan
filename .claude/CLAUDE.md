# みるみる診断：クラウドでのプレビュー手順

ユーザーが「プレビューして」「確認ページを更新して」と言ったら:
1. `node tools/site-preview/build.mjs` を実行（新しいページは先に `tools/site-preview/config.json` の `cards` に平易な日本語で追加）
2. `.preview-out/publish-files.json` のファイル一覧で、`tools/site-preview/artifact.json` の slug へ publish_files（`mode: "replace"`、label に版）。slug が無ければ新規作成し、`declare_capabilities` で `{"db":{"rules":[{"path":"","read":"view","write":"interact"}]}}` を宣言して artifact.json を更新
3. URL を伝え、撮影時に見つかった問題（build の `!` 行）があれば先に報告

「レビュー結果を見て」と言われたら:
1. artifact の `reviews` コレクションを db_query（`revision` が今の版、`handled` が false）
2. `bad` はコメントに沿って直す。`like` で `reference: true` のものは他ページをその見た目に揃える
3. 直したら `handled: true` を書き込み、もう一度プレビューを公開
詳細は `tools/site-preview/README.md`。
