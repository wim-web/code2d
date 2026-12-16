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
