'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../../src/engine/engine.js');
const binary = require('../../src/engine/binary.js');
const gpu = require('../../src/renderer/model.js');

// A single segment with one moving endpoint exercises the public APIs.
function segment() {
  return {
    version: 1,
    art: {width: 16, height: 16, paths: [{id: 'p', op: 'ML', xy: [0, 0, 4, 4], paint: '#fff'}]},
    rig: {
      parameters: {t: {min: 0, max: 1, default: 0}},
      bindings: [{input: 't', keys: [[0, []], [1, [['p', 'xy', [8, -4], 2]]]]}]
    },
    clips: {move: {durationMs: 100, tracks: {t: [[0, 0], [100, 1]]}}}
  };
}

test('clip time, GPU weights and path coordinates agree across a loop', () => {
  const data = segment();
  engine.validate(data);
  const actor = engine.load(data).play('move', {loop: true});
  const motion = engine.createMotion(data).play('move', {loop: true});
  const inputs = gpu.inputs(gpu.drivers(data.rig));
  for (const [dt, t] of [[25, .25], [50, .75], [25, 0], [150, .5]]) {
    const state = motion.update(dt).state();
    assert.deepEqual(actor.update(dt).state(), state);
    assert.equal(state.parameters.t, t);
    assert.equal(inputs.update(state.parameters)[3], t);
    assert.deepEqual(actor.pathAt('p').xy, [0, 0, 4 + 8 * t, 4 - 4 * t]);
  }
});

test('validation rejects invalid binding targets and out-of-range parameters', () => {
  const data = segment();
  assert.throws(() => engine.createMotion(data).set({t: 2}), /invalid parameter/);
  data.rig.bindings[0].keys[1][1][0][0] = 'missing';
  assert.throws(() => engine.validate(data), /missing target/);
});

test('a resolved pose deforms geometry independently of the motion clock', () => {
  const data = segment();
  const actor = engine.load(data);
  const motion = engine.createMotion(data);
  const deform = engine.createDeformer(data);
  for (const t of [1, 0.5, 0, 0.25]) {
    const pose = motion.set({t}).state().parameters;
    const [path] = deform(pose);
    assert.deepEqual([...path.xy.value], actor.set({t}).pathAt('p').xy);
  }
  assert.throws(() => deform({}), /missing parameter t/);
});

test('PRB1 expands signed deltas and rejects a truncated stream', () => {
  const data = segment();
  data.rig.bindings[0].keys[1][1][0][2] = [2, 1];
  const meta = Buffer.from(JSON.stringify(data));
  const header = Buffer.from('PRB1....');
  header.writeUInt32LE(meta.length, 4);
  const bytes = Buffer.concat([header, meta, Buffer.from([16, 7])]);
  const actor = engine.load(binary.decode(bytes)).seek('move', 50);
  assert.deepEqual(actor.pathAt('p').xy, [0, 0, 8, 2]);
  assert.throws(() => binary.decode(bytes.subarray(0, -1)), /Invalid PRB1/);
});

test('PRB1 decodes 1-byte, 2-byte, and multi-byte signed residuals identically', () => {
  const expected = [3, -5, 240, -512, 70000, -90000, 70010, -89995];
  const data = segment();
  data.art.paths[0].op = 'MLLLZ';
  data.art.paths[0].xy = [0, 0, 4, 0, 4, 4, 0, 4];
  data.rig.bindings[0].keys[1][1][0] = ['p', 'xy', [expected.length, 4], 0, 1 / 64];
  const meta = Buffer.from(JSON.stringify(data));
  const header = Buffer.alloc(8);
  header.write('PRB1', 0);
  header.writeUInt32LE(meta.length, 4);
  const stream = [];
  for (let i = 0; i < expected.length; i++) {
    const diff = expected[i] - (i >= 2 ? expected[i - 2] : 0);
    let zz = diff < 0 ? BigInt(-diff) * 2n - 1n : BigInt(diff) * 2n;
    do {
      let b = Number(zz & 127n);
      zz >>= 7n;
      if (zz > 0n) b |= 128;
      stream.push(b);
    } while (zz > 0n);
  }
  const decoded = binary.decode(Buffer.concat([header, meta, Buffer.from(stream)]));
  assert.deepEqual([...decoded.rig.bindings[0].keys[1][1][0][2]], expected);
});

test('signals, bends, rotations, sparse GPU slices, and shared masks stay consistent', () => {
  const model = {
    version: 1,
    art: {
      width: 64,
      height: 64,
      paths: [
        {id: 'm', mask: true, op: 'MLLLZ', xy: [0, 0, 32, 0, 32, 32, 0, 32], paint: '#fff'},
        {id: 'a', clips: ['m'], op: 'MLLLZ', xy: [2, 2, 12, 2, 12, 12, 2, 12], paint: '#1234'},
        {id: 'u', op: 'ML', xy: [0, 0, 10, 10], paint: {type: 'linear', coords: [0, 0, 10, 10], stops: [[0, '#000'], [1, '#ffffffff']]}, width: 2},
        {id: 'b', clips: ['m'], op: 'MLLLZ', xy: [4, 4, 20, 4, 20, 20, 4, 20], paint: '#abcdef'}
      ]
    },
    rig: {
      parameters: {
        x: {min: -1, max: 1, default: 0},
        y: {min: -1, max: 1, default: 0}
      },
      signals: [
        {id: 'curveX', op: 'curve', inputs: ['x'], keys: [[-1, -1], [0, 0], [1, 1]]},
        {id: 'spr', op: 'spring', inputs: ['curveX'], frequency: 12, damping: 0.6}
      ],
      bindings: [
        {input: 'x', keys: [[-1, [['b', 'xy', [-64, 32], 3, 1 / 64]]], [0, []], [1, [['b', 'xy', [128, -64], 2, 1 / 64]]]]}
      ],
      bends: [{origin: [0, 0], tip: [0, 32], scale: [4, 2], x: 'x', y: 'y', targets: ['a']}],
      rotations: [{input: 'x', pivot: [10, 10], degrees: 90, targets: ['b']}]
    },
    clips: {
      pan: {durationMs: 1000, easing: 'smooth', tracks: {x: [[0, 0], [500, 1], [1000, 0]], y: [[0, 0], [1000, 0.5]]}}
    }
  };
  engine.validate(model);
  const actor = engine.load(model).seek('pan', 500);
  const pb = actor.pathAt('b');
  assert.ok(Math.abs(pb.matrix[0]) < 1e-12 && Math.abs(pb.matrix[1] - 1) < 1e-12);
  assert.deepEqual(pb.xy.slice(2, 4), [22, 3]);

  // Resetting x back to 0 must restore rotated matrix to identity
  actor.set({x: 0, y: 0});
  assert.deepEqual(actor.pathAt('b').matrix, [1, 0, 0, 1, 0, 0]);

  const ch = gpu.channels(model);
  // Sparse 2-value slice on an 8-coord path allocates 1+2=3 packed vertices instead of 4+4=8
  assert.equal(ch.ints.length, 6);
  const cmds = gpu.commands(model.art.paths, ch.offsets);
  // Repeated mask 'm' shares the same contour ring array reference
  assert.equal(cmds[0].rings, cmds[3].rings);

  const inp = gpu.inputs(ch);
  actor.seek('pan', 250);
  const viaActor = Float32Array.from(inp.updateActor(actor));
  const viaState = Float32Array.from(inp.update(actor.state().parameters));
  assert.deepEqual(viaActor, viaState);
});

function face() {
  const data = segment();
  data.rig.parameters.blink = {min: 0, max: 1, default: 0};
  data.clips.close = {durationMs: 80, tracks: {blink: [[0, 1]]}};
  return data;
}

function pose(t, durationMs = 100) {
  return {durationMs, tracks: {t: [[0, t]]}};
}

test('set retargets only the specified base values and leaves playing clips alone', () => {
  const actor = engine.createMotion(face());
  assert.equal(actor.describe, undefined);
  assert.equal(actor.pathAt, undefined);
  assert.equal(actor.set({t: 1, blink: 1}, {durationMs: 100}), actor);
  assert.equal(actor.update(25), actor);
  assert.deepEqual(actor.state(), {
    playing: true, base: {t: .15625, blink: .15625}, clips: [],
    parameters: {t: .15625, blink: .15625}
  });
  assert.equal(actor.play('close'), actor);
  actor.set({t: 0}, {durationMs: 50, easing: 'linear'}).update(25);
  assert.deepEqual(actor.state(), {
    playing: true, base: {t: .078125, blink: .5},
    clips: [{id: 'close', time: 25, durationMs: 80, loop: false, blend: 'override', weight: 1}],
    parameters: {t: .078125, blink: 1}
  });
  actor.set({blink: .25}).update(25);
  assert.deepEqual(actor.state().parameters, {t: 0, blink: 1});
  actor.update(30);
  assert.deepEqual(actor.state(), {
    playing: false, base: {t: 0, blink: .25}, clips: [], parameters: {t: 0, blink: .25}
  });
});

test('named and inline clips compose in play order before clamping, normalization and signals', () => {
  const data = face();
  data.rig.normalize = [['t', 'blink']];
  data.rig.signals = [{id: 'total', op: 'sum', inputs: ['t', 'blink']}];
  const inputs = gpu.inputs(gpu.drivers(data.rig));
  const actor = engine.load(data).set({t: .75});
  actor.play('close', {weight: .5}).play(pose(.75), {blend: 'add'})
    .play({...pose(-.25), blend: 'add'});
  assert.deepEqual(actor.state().parameters, {t: 2/3, blink: 1/3, total: 1});
  assert.deepEqual(actor.state().clips.map(c => c.id), ['close', null, null]);
  assert.deepEqual(actor.state().base, {t: .75, blink: 0});
  assert.equal(inputs.updateActor(actor)[3], Math.fround(2/3));
  actor.play(pose(.25), {weight: .75, id: 'turn'});
  assert.deepEqual(actor.state().parameters, {t: .5, blink: .5, total: 1});
  assert.equal(inputs.updateActor(actor)[3], .5);
  assert.deepEqual(actor.pathAt('p').xy, [0, 0, 8, 2]);
  assert.equal(actor.stop('turn'), actor);
  assert.equal(inputs.updateActor(actor)[3], Math.fround(2/3));
  assert.equal(actor.stop(), actor);
  assert.deepEqual(actor.state().parameters, {t: .75, blink: 0, total: .75});
});

test('fades expose the changing base, and stopping mid-fade starts at the current weight', () => {
  const actor = engine.createMotion(face()).set({t: 1}, {durationMs: 100, easing: 'linear'});
  actor.play({...pose(1), fadeInMs: 10, fadeOutMs: 10}, {fadeMs: 50, fadeInMs: 20});
  assert.equal(actor.state().parameters.t, 0);
  actor.update(10);
  assert.equal(actor.state().parameters.t, .55);
  actor.update(65);
  assert.equal(actor.state().parameters.t, .875);
  actor.update(25);
  assert.equal(actor.state().playing, false);
  assert.equal(actor.state().parameters.t, 1);
  actor.play('move', {loop: true}).play('close', {weight: .5, fadeInMs: 40}).update(20);
  assert.equal(actor.state().parameters.blink, .25);
  actor.stop('close', {fadeOutMs: 20}).update(10);
  assert.equal(actor.state().parameters.blink, .125);
  actor.update(10);
  assert.deepEqual(actor.state().parameters, {t: .4, blink: 0});
  actor.stop(undefined, {fadeMs: 20}).update(10);
  assert.equal(actor.state().parameters.t, .75);
  actor.update(10);
  assert.equal(actor.state().playing, false);
  assert.equal(actor.state().parameters.t, 1);
  assert.equal(actor.reset().play(pose(1), {fadeOutMs: 200}).state().parameters.t, .5);
});

test('replaying an ID crossfades shared tracks once and fades out outgoing-only tracks', () => {
  const data = face();
  data.clips.both = {durationMs: 100, tracks: {t: [[0, 1]], blink: [[0, 1]]}};
  const actor = engine.createMotion(data).play('both', {loop: true}).update(5);
  actor.play(pose(1), {id: 'both', fadeInMs: 40}).update(20);
  assert.deepEqual(actor.state().clips.map(c => c.weight), [.5, .5]);
  assert.deepEqual(actor.state().parameters, {t: 1, blink: .5});
  actor.update(20);
  assert.equal(actor.state().clips.length, 1);
  assert.deepEqual(actor.state().parameters, {t: 1, blink: 0});
  actor.play(pose(0), {id: 'both', fadeInMs: 40}).update(10);
  assert.equal(actor.state().parameters.t, .75);
  actor.play('both');
  assert.equal(actor.state().clips.length, 1);
  actor.update(90).play('both', {fadeInMs: 40}).update(20);
  assert.deepEqual(actor.state().parameters, {t: 1, blink: 1});
  actor.stop().play('move', {blend: 'add'}).update(50).play('move', {blend: 'add', fadeInMs: 20}).update(10);
  assert.equal(actor.state().parameters.t, .35);
});

test('replacing a zero-weight clip preserves the fade it started', () => {
  const fade = {id: 'turn', loop: true, fadeInMs: 100};
  const actor = engine.createMotion(face()).play(pose(1), {id: 'turn', loop: true})
    .play(pose(1), {...fade, weight: 0}).update(50);
  assert.equal(actor.state().parameters.t, .5);

  actor.play(pose(0), fade).update(25);
  assert.equal(actor.state().parameters.t, .25 * .75);
  actor.update(25);
  assert.equal(actor.state().parameters.t, 0);
  actor.update(50);
  assert.equal(actor.state().clips.length, 1);
});

test('hold commits only the final contribution of a completed one-shot', () => {
  const actor = engine.createMotion(face()).set({t: .25, blink: 1}, {durationMs: 200, easing: 'linear'});
  actor.play('move', {hold: true, fadeMs: 20}).update(120);
  assert.deepEqual(actor.state().base, {t: 1, blink: .6});
  assert.equal(actor.state().playing, true);
  actor.play({...pose(-.5, 80), blend: 'add', hold: true}, {weight: .5}).update(80);
  assert.deepEqual(actor.state().base, {t: .75, blink: 1});
  assert.equal(actor.state().playing, false);
  actor.play(pose(0), {hold: true}).update(95).stop(undefined, {fadeMs: 20}).update(20);
  assert.equal(actor.state().base.t, .75);
  actor.play(pose(0), {hold: true, loop: true}).update(120).stop();
  assert.equal(actor.state().parameters.t, .75);
  actor.set({t: 1}, {durationMs: 100}).play(pose(0, 20), {weight: 0, hold: true}).update(100);
  assert.equal(actor.state().parameters.t, 1);
});

function dynamicFace() {
  const data = face();
  data.rig.signals = [
    {id: 'target', op: 'sum', inputs: ['t']},
    {id: 'speed', op: 'rate', inputs: ['target']},
    {id: 'tail', op: 'lag', inputs: ['target'], frequency: 10, damping: .5},
    {id: 'follow', op: 'spring', inputs: ['target'], frequency: 10, damping: .5},
    {id: 'envelope', op: 'relax', inputs: ['speed'], attackMs: 10, releaseMs: 20},
    {id: 'twice', op: 'sum', inputs: ['follow'], weights: [2]}
  ];
  return data;
}

test('instant set moves the physics reference without introducing impulses or erasing motion', () => {
  const data = dynamicFace();
  const actor = engine.load(data).set({t: .25}).update(16);
  assert.deepEqual(actor.state().parameters, {
    t: .25, blink: 0, target: .25, speed: 0, tail: 0, follow: .25, envelope: 0, twice: .5
  });
  actor.set({t: .75}, {durationMs: 100, easing: 'linear'}).update(20);
  const before = actor.state().parameters;
  assert.ok(before.tail < 0 && before.envelope > 0);
  assert.ok(Math.abs(before.speed - 5) < 1e-12);
  actor.set({t: .6});
  const after = actor.state().parameters;
  assert.equal(after.speed, before.speed);
  assert.equal(after.envelope, before.envelope);
  assert.ok(Math.abs(after.tail - before.tail) < 1e-12);
  assert.ok(Math.abs(after.follow - before.follow - .25) < 1e-12);
  actor.update(4);
  assert.equal(actor.state().parameters.speed, 0);

  const moving = engine.createMotion(data).play('move').update(40);
  const reference = engine.createMotion(data).play('move').update(52);
  moving.play('close').set({blink: .5}).update(12);
  assert.deepEqual(moving.state().parameters, {...reference.state().parameters, blink: 1});
  moving.set({blink: 0}, {durationMs: 20});
  assert.equal(moving.reset(), moving);
  assert.deepEqual(moving.update(20).state(), engine.createMotion(data).state());
});

test('base, loop fades and coupled physics advance together in at most 4 ms steps', () => {
  const data = dynamicFace();
  const start = () => engine.createMotion(data)
    .set({t: .5}, {durationMs: 200})
    .play(pose(.25, 20), {loop: true, blend: 'add', fadeMs: 40});
  const actor = start().update(40);
  assert.equal(actor.state().clips[0].time, 0);
  assert.equal(actor.state().clips[0].weight, 1);
  assert.ok(actor.state().parameters.tail < 0);
  const uninterrupted = engine.createMotion(data)
    .set({t: .5}, {durationMs: 200})
    .play(pose(.25, 200), {blend: 'add', fadeMs: 40}).update(40);
  assert.deepEqual(actor.state().parameters, uninterrupted.state().parameters);
  const reference = start();
  for (let i = 0; i < 15; i++) reference.update(4);
  assert.deepEqual(actor.update(21.5).state(), reference.update(1.5).state());
});

test('seek isolates and freezes the requested sample, including the end key', () => {
  const data = dynamicFace();
  const actor = engine.load(data).play('close').set({blink: 1}, {durationMs: 80}).update(40);
  assert.equal(actor.seek('move', 52), actor);
  const preview = actor.state();
  assert.equal(preview.playing, false);
  assert.equal(preview.clips.length, 1);
  assert.equal(preview.clips[0].time, 52);
  assert.deepEqual(actor.update(500).state(), preview);
  assert.deepEqual(actor.seek(data.clips.move, 52).state().parameters, preview.parameters);
  assert.deepEqual(actor.seek('move', 1000).pathAt('p').xy, [0, 0, 12, 0]);
  assert.equal(actor.state().base.t, 0);
  actor.play('close');
  assert.deepEqual(actor.state().clips.map(c => c.id), ['close']);
  assert.equal(actor.state().parameters.t, 0);
  actor.seek('move', -1).set({t: .75});
  assert.equal(actor.state().clips.length, 0);
  assert.equal(actor.state().parameters.t, .75);
});

test('state snapshots and parameter previews never modify the live pose or clip data', () => {
  const actor = engine.createMotion(dynamicFace());
  const clip = pose(.5);
  actor.set({t: .25}).play(clip).update(20);
  const live = actor.state();
  const view = actor.state({t: 1});
  assert.equal(view.parameters.target, 1);
  assert.equal(view.parameters.follow, live.parameters.follow);
  view.base.t = 0;
  view.clips[0].weight = 0;
  view.parameters.t = 0;
  assert.deepEqual(actor.state(), live);
  clip.tracks.t[0][1] = .75;
  assert.equal(actor.update(4).state().parameters.t, .5);
});

test('named and inline clips validate the effective blend and reject invalid commands atomically', () => {
  const data = face();
  data.clips.down = {...pose(-1), blend: 'add'};
  engine.validate(data);
  const actor = engine.createMotion(data).set({t: .75}).play('down', {weight: .5});
  assert.equal(actor.state().parameters.t, .25);
  const before = actor.state();
  for (const invalid of [
    () => actor.play('down', {blend: 'override'}),
    () => actor.play(pose(-1)),
    () => actor.play(pose(-1.1), {blend: 'add'}),
    () => actor.play(pose(1, 0)),
    () => actor.play({durationMs: 1, tracks: {missing: [[0, 1]]}}),
    () => actor.play({durationMs: 1, tracks: {t: [[1, 0], [1, 1]]}}),
    () => actor.play('down', {weight: -1}),
    () => actor.play('down', {weight: 2}),
    () => actor.play(pose(1), {id: 'down', fadeInMs: 100, weight: 1 + Number.EPSILON}),
    () => actor.play('down', {id: ''}),
    () => actor.play('down', {fadeMs: -1}),
    () => actor.play('down', {loop: 1}),
    () => actor.play('down', {hold: 'yes'}),
    () => actor.play('unknown'),
    () => actor.stop('down', {fadeOutMs: NaN}),
    () => actor.seek('move', Infinity),
    () => actor.seek(pose(NaN)),
    () => actor.set({t: 1, blink: -1}),
    () => actor.set({t: 1}, {durationMs: -1}),
    () => actor.set({t: 1}, {easing: 'unknown'}),
    () => actor.update(600001),
    () => actor.update(-1),
    () => actor.state({missing: 0})
  ]) {
    assert.throws(invalid, /PathRig:/);
    assert.deepEqual(actor.state(), before);
  }
  for (const invalid of [{blend: 'unknown'}, {fadeInMs: Infinity}, {hold: 1}, pose(-2)]) {
    data.clips.invalid = invalid.tracks ? {...invalid, blend: 'add'} : {...pose(1), ...invalid};
    assert.throws(() => engine.validate(data), /PathRig:/);
  }
});

test('rapid replacements finish earlier fades on schedule without weakening a held pose', () => {
  const actor = engine.createMotion(face()).play('close', {loop: true});
  for (let i = 0; i < 100; i++) {
    actor.play('close', {loop: true, fadeInMs: 100}).update(10);
    const {clips, parameters} = actor.state();
    assert.ok(clips.length <= 10);
    assert.ok(Math.abs(parameters.blink - 1) < 1e-12);
  }
  actor.update(90);
  assert.equal(actor.state().clips.length, 1);
});

test('a hold samples the base at its exact end, even between 4 ms steps', () => {
  const start = () => engine.createMotion(segment()).set({t: .5}, {durationMs: 100, easing: 'linear'})
    .play(pose(.25, 5), {blend: 'add', hold: true});
  const end = start().update(8).state();
  assert.equal(end.base.t, .275);
  assert.deepEqual(end, start().update(5).update(3).state());
});

test('interleaved ID crossfades, stopping mid-fade, and phased multi-key clips stay isolated', () => {
  const data = face();
  data.clips.wave = {durationMs: 100, tracks: {t: [[0, 0], [25, .4], [50, 1], [75, .2], [100, 0]]}};
  const actor = engine.createMotion(data)
    .play(pose(1), {id: 'a', loop: true})
    .play('close', {id: 'b', loop: true})
    .play(pose(1), {id: 'a', loop: true, fadeInMs: 40})
    .play('close', {id: 'b', loop: true, fadeInMs: 80})
    .update(20);
  assert.ok(Math.abs(actor.state().parameters.t - 1) < 1e-12);
  assert.ok(Math.abs(actor.state().parameters.blink - 1) < 1e-12);
  actor.stop('a', {fadeOutMs: 20}).update(10);
  assert.ok(Math.abs(actor.state().parameters.t - .5) < 1e-12);
  assert.ok(Math.abs(actor.state().parameters.blink - 1) < 1e-12);
  actor.update(10);
  assert.equal(actor.state().parameters.t, 0);

  // Two layers sharing one multi-key clip at different phases must sample independently.
  const phased = engine.createMotion(data).play('wave', {id: 'w1', loop: true}).update(25)
    .play('wave', {id: 'w2', loop: true, blend: 'add', weight: .5}).update(25);
  assert.ok(Math.abs(phased.state().parameters.t - 1) < 1e-12);
  phased.update(25);
  assert.ok(Math.abs(phased.state().parameters.t - .7) < 1e-12);
});

test('concurrent base transitions finish out of order, retarget cleanly, and settle physics', () => {
  const data = dynamicFace();
  data.rig.parameters.extra = {min: 0, max: 1, default: 0};
  const actor = engine.createMotion(data)
    .set({t: 1}, {durationMs: 40, easing: 'linear'})
    .set({blink: 1}, {durationMs: 20, easing: 'linear'})
    .set({extra: 1}, {durationMs: 60, easing: 'linear'});
  actor.update(20);
  assert.deepEqual(actor.state().base, {t: .5, blink: 1, extra: 1 / 3});
  actor.set({t: .5}).set({extra: 0}, {durationMs: 20, easing: 'linear'}).update(20);
  assert.deepEqual(actor.state().base, {t: .5, blink: 1, extra: 0});
  assert.equal(actor.state().playing, false);
  // Idle physics settle over multiple frames without re-composing, then react to a new edit.
  const beforeSettle = actor.state().parameters.follow;
  actor.update(80);
  assert.notEqual(actor.state().parameters.follow, beforeSettle);
  actor.set({t: 1}, {durationMs: 20, easing: 'linear'}).update(20);
  assert.equal(actor.state().parameters.t, 1);
});
