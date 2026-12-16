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
