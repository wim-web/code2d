# Code2D

Code2D は、ブラウザで動作する 2D ベクターアニメーションエンジンです。PathRig 形式のモデルを読み込み、キーフレームやユーザー入力に応じて図形を変形し、WebGPU で描画します。

## アプリへの組み込み

モデルと操作画面はこのリポジトリに含まれません。アプリ側でモデルと描画先のキャンバスを用意し、再生の開始・停止やフレームレートを制御します。

### 姿勢と動きを組み合わせる

`set()` で保ちたい姿勢を決め、`play()` で一時的な動きを重ねます。例えば、`headPitch`（−1〜1）と `blink`（0〜1）があり、`eyes.close` がまぶただけを動かすモデルなら、次のように操作できます。

```js
const actor = Code2D.engine.load(model);
actor.set({headPitch: -0.4}, {durationMs: 300});
actor.play('eyes.close', {loop: true, fadeInMs: 100});
actor.play({
  durationMs: 400,
  blend: 'add',
  tracks: {headPitch: [[0, 0], [160, -0.2], [400, 0]]}
});

actor.update(400); // 実際の描画ループでは毎フレームの経過時間をミリ秒で渡す
actor.stop('eyes.close', {fadeOutMs: 100});
actor.update(100);
console.log(actor.state().parameters);
```

| 操作 | 挙動 |
| --- | --- |
| `set(values, {durationMs, easing})` | 指定した値だけを変更します。標準は即時反映です。時間を指定すると現在のベース値から `smooth` または `linear` で補間します。標準は `smooth` です。 |
| `play(clip, options)` | モデル内の名前か、`durationMs` と `tracks` を持つクリップを渡します。各トラックには時刻順の `[ミリ秒, 値]` を1組以上書きます。 |
| `stop(id, {fadeOutMs})` | 指定した ID の動きを現在の重みから解除します。`stop()` は全クリップを即時停止します。ベースの補間は続きます。 |
| `update(dt)` | 0〜600000 ms を最大4 ms ずつ進めます。ベースの補間、クリップの合成、範囲制限、正規化、物理信号の順に評価します。 |
| `seek(clip, time)` | 現在のベース値で補間を止め、指定クリップだけを先頭から指定時刻まで計算して静止します。`set()` や `play()` でプレビューを終了します。 |
| `reset()` | 全パラメーターを初期値に戻し、補間、再生、物理信号の履歴をクリアします。 |

クリップは再生順に重なります。`play()` の `weight` はどちらの合成方法でも0以上1以下（標準1）で、範囲外の値を指定するとエラーになります。

- `blend: 'override'`（標準）は、その時点の値からキーの値へ `weight` に応じて補間します。
- `blend: 'add'` は、キーの値に `weight` を掛けた差分を加えます。キーの値の絶対値は対象パラメーターの `max - min` までです。
- `id` の標準値はクリップ名です。即席クリップは無名で、個別に停止するには `id` を指定します。同じ ID を再生すると、新しい `fadeInMs` に合わせて入れ替わります。
- `fadeInMs` と `fadeOutMs` は標準で0です。`fadeMs` で両方を一括指定できます。`loop: true` では開始時だけフェードインし、周回時も物理信号を保ちます。
- 単発再生が終わると、その下の動きや姿勢に戻ります。`hold: true` の場合は終了時のフェードを省き、対象トラックの終端値を重みと合成方法に従ってベースに反映します。途中で停止した場合は反映しません。

`state()` は補間または再生中かを示す `playing`、現在のベース値 `base`、各クリップの `id`・`time`・`durationMs`・`loop`・`blend`・`weight` を含む配列 `clips`、物理信号を含む最終値 `parameters` を返します。`state(values)` は現在の状態を変更せずに値を試算します。

`createMotion(model)` でも同じ操作が可能です。パスの座標を得る `pathAt(id)` は `load(model)` で使えます。

旧 API から移行する場合は、`describe()` の代わりにモデルの `rig.parameters` と `clips` を参照し、再生位置は `state().clips` から取得してください。`set()` は再生を継続するので `keepClip` は不要です。`dynamic` と `dt` を使っていた追従入力は `actor.set(values, {durationMs: dt, easing: 'linear'}).update(dt)` に置き換えられます。

## 動作環境

WebGPU 対応ブラウザで、HTTPS または localhost からページを開いてください。
