# Code2D

Code2D は、ブラウザで動作する 2D ベクターアニメーションエンジンです。PathRig 形式のモデルを読み込み、キーフレームやユーザー入力に応じて図形を変形し、WebGPU で描画します。

## アプリへの組み込み

配布用の `code2d.min.js` は [GitHub Releases](https://github.com/wim-web/code2d/releases) から取得します。通常の `<script>` タグで読み込むと、グローバル変数 `Code2D` からエンジン、モデルの復号、WebGPU 描画を利用できます。

```html
<canvas id="actor" width="512" height="512"></canvas>
<script src="./code2d.min.js"></script>
<script type="module">
  const response = await fetch('./character.prb.gz');
  if (!response.ok) throw new Error('モデルを読み込めませんでした');
  const model = await Code2D.binary.readFile(await response.blob());
  Code2D.engine.validate(model);
  const actor = Code2D.engine.createMotion(model);
  const renderer = await Code2D.webgpu.create(document.querySelector('#actor'), model);
  renderer.draw(actor);
</script>
```

モデルと操作画面はこのリポジトリに含まれません。アプリ側でモデルと描画先のキャンバスを用意し、再生の開始・停止やフレームレートを制御します。

## 動作環境

WebGPU 対応ブラウザで、HTTPS または localhost からページを開いてください。

## 利用側でのバージョン固定

利用する版のタグを `code2d.version` に1行で保存します。たとえば `v20261217.42` です。アプリのビルド時に GitHub CLI でその版の JS を取得できます。

```sh
gh release download "$(cat code2d.version)" --repo wim-web/code2d --pattern code2d.min.js --dir public --clobber
```

Renovate を使う場合は、利用側の `renovate.json` に以下の設定を追加します。新しいリリースが出ると、Renovate が `code2d.version` の更新を提案します。日付の変更を minor、同日中の更新を patch として比較します。これらの区分は API の互換性を表しません。

```json
{
  "customManagers": [
    {
      "customType": "regex",
      "managerFilePatterns": ["/^code2d\\.version$/"],
      "matchStrings": ["(?<currentValue>v[0-9]{8}\\.[0-9]+)"],
      "datasourceTemplate": "github-releases",
      "depNameTemplate": "wim-web/code2d",
      "versioningTemplate": "regex:^v(?<minor>[0-9]{8})\\.(?<patch>[0-9]+)$"
    }
  ]
}
```

## リリース

PR のマージや直接の push で `main` の `src/engine/`、`src/renderer/`、`scripts/build.mjs` のいずれかが変わると、GitHub Actions がテストとビルドを実行します。生成した JS の読み込みを確認したら、対象コミットにタグを付け、リリースノートと `code2d.min.js` を GitHub Releases に公開します。

タグは `vYYYYMMDD.N` です。日付はワークフロー作成時の日本時間、`N` は Release ワークフローの通し番号です。日付が変わっても連番は続き、失敗した実行の分は欠番になります。同じ実行を再試行すると元のタグを使い、公開済みの版は上書きしません。`v20261217.42` の場合、`Code2D.version` は `20261217.42` です。

Node.js 24 と npm があれば、公開せずに `dist/code2d.min.js` をビルドできます。ビルド時に npx で esbuild を取得します。

```sh
node scripts/build.mjs v20261217.42
```
