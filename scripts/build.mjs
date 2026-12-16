import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const tag = process.argv[2];
if (!/^v\d{8}\.[1-9]\d*$/.test(tag)) {
  throw new Error('Expected a release tag such as v20261217.42');
}
const version = tag.slice(1);
const root = new URL('../', import.meta.url);
const bundle = execFileSync('npx', [
  '--yes', 'esbuild@0.28.2', '--bundle', '--minify', '--platform=browser',
  '--format=iife', '--global-name=Code2D', `--banner:js=/*! Code2D ${tag} */`,
], {
  cwd: root,
  encoding: 'utf8',
  input: `
    export const version = ${JSON.stringify(version)};
    export const engine = require('./src/engine/engine.js');
    export const binary = require('./src/engine/binary.js');
    export const webgpu = require('./src/renderer/webgpu.js');
  `,
});

// Load like a classic script without access to Node's require or module.
const browser = {TextDecoder, navigator: {}};
runInNewContext(bundle, browser);
const {engine, binary, webgpu} = browser.Code2D;
assert.equal(browser.Code2D.version, version);
assert.equal(typeof engine.createMotion, 'function');
assert.equal(typeof binary.readFile, 'function');
assert.equal(webgpu.supported(), false);
await assert.rejects(webgpu.create(), /WebGPU unavailable/);

mkdirSync(new URL('dist/', root), {recursive: true});
writeFileSync(new URL('dist/code2d.min.js', root), bundle);
console.log(`Code2D ${tag} → dist/code2d.min.js (${Buffer.byteLength(bundle)} bytes)`);
