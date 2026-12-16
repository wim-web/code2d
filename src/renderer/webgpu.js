// WebGPU compute + 16x16 tile-based analytic rasterizer for PathRig v1 models.
// Uses per-tile-row scanline-tight binning, 2-level tile command bitmasks,
// workgroup clip culling, and cooperative shared-memory edge evaluation.
// Runs on standard core WebGPU (portable across desktop Chrome, iOS Safari, Android).
'use strict';
const PathRigWebGPU=(()=>{
  function getGPUModel(){
    if(typeof PathRigGPUModel==='object')return PathRigGPUModel;
    if(typeof require==='function')return require('./model.js');
    throw Error('PathRigGPUModel unavailable');
  }
  function makeFrameStruct(stride){
    return `
      struct Frame {
        camera: vec4<f32>,   // scale, tx, ty, invScale
        dims: vec4<u32>,     // width, height, tilesX, tilesY
        counts: vec4<u32>,   // cmdCount, cmdWords, propsCount, pointsCount
        extra: vec4<u32>,    // vertCount, pathCount, summaryWords, 0
      };
      const STRIDE: u32 = ${stride}u;
    `;
  }

  // Pass 1 & 2: Deform materials and control points.
  function makeDeformCode(frameStruct){
    return `
    ${frameStruct}
    @group(0) @binding(0) var<uniform> frame: Frame;
    @group(0) @binding(1) var<storage, read> drive: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read> links: array<vec2<i32>>;
    @group(0) @binding(3) var<storage, read> packedXY: array<u32>;
    @group(0) @binding(4) var<storage, read> deltas: array<vec4<f32>>;
    @group(0) @binding(5) var<storage, read> propsRest: array<vec4<f32>>;
    @group(0) @binding(6) var<storage, read> pointsRest: array<vec4<f32>>;
    @group(0) @binding(7) var<storage, read_write> materials: array<vec4<f32>>;
    @group(0) @binding(8) var<storage, read_write> controls: array<vec2<f32>>;

    fn xform(m: vec4<f32>, v: vec2<f32>) -> vec2<f32> {
      return mat2x2<f32>(m.xy, m.zw) * v;
    }

    fn readDeltaProp(index: i32, offset: i32) -> vec4<f32> {
      let p = links[index];
      if (p.x < 0) { return vec4<f32>(0.0); }
      return deltas[p.x + offset];
    }

    fn readDeltaXY(index: i32, offset: u32) -> vec2<f32> {
      let p = links[index];
      if (p.x < 0) { return vec2<f32>(0.0); }
      let packedInfo = bitcast<u32>(p.y);
      let fmt = packedInfo & 3u;
      let vStart = (packedInfo >> 2u) & 0x7fffu;
      let vEnd = packedInfo >> 17u;
      if (vEnd != 0u && (offset < vStart || offset >= vEnd)) { return vec2<f32>(0.0); }
      let local = offset - vStart;
      let base = u32(p.x);
      if (fmt != 0u) {
        let raw = bitcast<i32>(packedXY[base + local]);
        let dx = f32(extractBits(raw, 0u, 16u));
        let dy = f32(extractBits(raw, 16u, 16u));
        let unit = select(1.0 / 16384.0, 1.0 / 64.0, fmt == 1u);
        return vec2<f32>(dx * unit, dy * unit);
      }
      let d = deltas[base + (local >> 1u)];
      return select(d.zw, d.xy, (local & 1u) == 0u);
    }

    fn morphProp(rest: vec4<f32>, info: vec4<f32>) -> vec4<f32> {
      var sum = vec4<f32>(0.0);
      let count = i32(info.y);
      let start = i32(info.x);
      let offset = i32(info.z);
      for (var i = 0; i < count; i++) {
        let link = links[start + i];
        let drv = drive[link.x];
        if (drv.z != 0.0) { sum += drv.z * readDeltaProp(link.y + i32(drv.x), offset); }
        if (drv.w != 0.0) { sum += drv.w * readDeltaProp(link.y + i32(drv.y), offset); }
      }
      return rest + sum;
    }

    fn morphXY(rest: vec2<f32>, start: i32, count: i32, offset: u32) -> vec2<f32> {
      var sum = vec2<f32>(0.0);
      for (var i = 0; i < count; i++) {
        let link = links[start + i];
        let drv = drive[link.x];
        if (drv.z != 0.0) { sum += drv.z * readDeltaXY(link.y + i32(drv.x), offset); }
        if (drv.w != 0.0) { sum += drv.w * readDeltaXY(link.y + i32(drv.y), offset); }
      }
      return rest + sum;
    }

    @compute @workgroup_size(256)
    fn cs_properties(@builtin(global_invocation_id) gid: vec3<u32>) {
      let id = gid.x;
      if (id >= frame.counts.z) { return; }
      let rest = propsRest[id * 2u];
      let info = propsRest[id * 2u + 1u];
      if (id < frame.extra.y * STRIDE && (id % STRIDE) == 6u) {
        var offset = vec2<f32>(0.0);
        if (info.w > 0.0) {
          let v = drive[u32(info.w) - 1u].xy;
          let arg = clamp(vec2<f32>(1.43, 1.35) * (v + info.z * vec2<f32>(v.y, -v.x)), vec2<f32>(-10.0), vec2<f32>(10.0));
          let b = info.xy * tanh(arg);
          offset = xform(rest, b);
        }
        materials[id] = vec4<f32>(offset, 0.0, 0.0);
      } else {
        var v = morphProp(rest, info);
        if (info.w > 0.0) {
          let drv = drive[u32(info.w) - 1u];
          let c = cos(drv.x); let s = sin(drv.x);
          let turn = mat2x2<f32>(vec2<f32>(c, s), vec2<f32>(-s, c));
          if (info.z == 0.0) { v = vec4<f32>(turn * v.xy, turn * v.zw); }
          else { v = vec4<f32>(drv.yz + turn * (v.xy - drv.yz), v.zw); }
        }
        materials[id] = v;
      }
    }

    @compute @workgroup_size(256)
    fn cs_controls(@builtin(global_invocation_id) gid: vec3<u32>) {
      let id = gid.x;
      if (id >= frame.counts.w) { return; }
      let rest = pointsRest[id];
      let base = u32(rest.z) * STRIDE;
      let trans = materials[base + 1u];
      let firstCtrl = u32(materials[base + 4u].z);
      var p = morphXY(rest.xy, i32(trans.z), i32(trans.w), id - firstCtrl);
      if (rest.w != 0.0) { p += rest.w * materials[base + 6u].xy; }
      controls[id] = xform(materials[base], p) + trans.xy;
    }
  `;
  }

  // Pass 3: Evaluate all contour vertices (including quadratic/cubic Bezier samples) into screen pixels.
  function makeEvalCode(frameStruct){
    return `
    ${frameStruct}
    @group(0) @binding(0) var<uniform> frame: Frame;
    @group(0) @binding(1) var<storage, read> controls: array<vec2<f32>>;
    @group(0) @binding(2) var<storage, read> vertRefs: array<vec2<f32>>;
    @group(0) @binding(3) var<storage, read_write> screenPts: array<vec2<f32>>;

    @compute @workgroup_size(256)
    fn cs_eval_verts(@builtin(global_invocation_id) gid: vec3<u32>) {
      let id = gid.x;
      if (id >= frame.extra.x) { return; }
      let refv = vertRefs[id];
      let idx = u32(refv.x);
      var p = controls[idx];
      if (refv.y != 0.0) {
        let t = fract(refv.y);
        let s = 1.0 - t;
        let b = controls[idx + 1u];
        let c = controls[idx + 2u];
        if (refv.y < 3.0) {
          p = s * s * p + 2.0 * s * t * b + t * t * c;
        } else {
          p = s * s * s * p + 3.0 * s * t * (s * b + t * c) + t * t * t * controls[idx + 3u];
        }
      }
      screenPts[id] = p * frame.camera.x + frame.camera.yz;
    }
  `;
  }

  // Pass 4: Exact per-tile-row scanline-tight binning (cuts diagonal hair overdraw 2-4x)
  // and writes both per-tile command bitmask + 2-level summary bitmask.
  function makeBinCode(frameStruct){
    return `
    ${frameStruct}
    struct CmdMeta {
      pathId: u32,
      tag: u32,
      edgeStart: u32,
      edgeCount: u32,
      strokeWidth: f32,
      vertStart: u32,
      vertCount: u32,
      pad0: u32,
    };
    @group(0) @binding(0) var<uniform> frame: Frame;
    @group(0) @binding(1) var<storage, read> materials: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read> screenPts: array<vec2<f32>>;
    @group(0) @binding(3) var<storage, read> edges: array<vec2<u32>>;
    @group(0) @binding(4) var<storage, read> cmdMeta: array<CmdMeta>;
    @group(0) @binding(5) var<storage, read_write> tileMask: array<atomic<u32>>;
    @group(0) @binding(6) var<storage, read_write> tileSummary: array<atomic<u32>>;

    const MAX_ROWS: u32 = 256u;
    var<workgroup> rowMinX: array<atomic<i32>, 256>;
    var<workgroup> rowMaxX: array<atomic<i32>, 256>;
    var<workgroup> wgRowMin: atomic<u32>;
    var<workgroup> wgRowMax: atomic<u32>;
    var<workgroup> wgMinX: array<f32, 64>;
    var<workgroup> wgMinY: array<f32, 64>;
    var<workgroup> wgMaxX: array<f32, 64>;
    var<workgroup> wgMaxY: array<f32, 64>;

    @compute @workgroup_size(64)
    fn cs_bin_paths(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lidv: vec3<u32>) {
      let cmdIdx = wid.x;
      if (cmdIdx >= frame.counts.x) { return; }
      let lid = lidv.x;
      let cmd = cmdMeta[cmdIdx];
      let maskId = cmd.tag >> 16u;
      let base = cmd.pathId * STRIDE;
      if (maskId == 0u && materials[base + 2u].x <= 0.00001) { return; }

      let tilesX = frame.dims.z;
      let tilesY = frame.dims.w;
      let W = f32(frame.dims.x);
      let H = f32(frame.dims.y);
      let wordOff = cmdIdx >> 5u;
      let bit = 1u << (cmdIdx & 31u);
      let sumOff = wordOff >> 5u;
      let sumBit = 1u << (wordOff & 31u);
      let words = frame.counts.y;
      let sumWords = frame.extra.z;
      let isFill = cmd.strokeWidth == 0.0;

      var pad = vec2<f32>(0.0);
      if (!isFill) {
        let m = materials[base];
        pad = frame.camera.x * 0.5 * cmd.strokeWidth * vec2<f32>(length(m.xz), length(m.yw)) + 0.5;
      }

      if (tilesY <= MAX_ROWS) {
        if (lid == 0u) {
          atomicStore(&wgRowMin, tilesY);
          atomicStore(&wgRowMax, 0u);
        }
        for (var r = lid; r < tilesY; r += 64u) {
          atomicStore(&rowMinX[r], i32(tilesX));
          atomicStore(&rowMaxX[r], -1);
        }
        workgroupBarrier();
        var localR0 = tilesY;
        var localR1 = 0u;
        for (var i = lid; i < cmd.edgeCount; i += 64u) {
          let e = edges[cmd.edgeStart + i];
          let p0 = screenPts[e.x];
          let p1 = screenPts[e.y];
          if (isFill && all(p0 == p1)) { continue; }
          let loY = min(p0.y, p1.y) - pad.y;
          let hiY = max(p0.y, p1.y) + pad.y;
          if (hiY <= 0.0 || loY >= H) { continue; }
          let loX = min(p0.x, p1.x) - pad.x;
          let hiX = max(p0.x, p1.x) + pad.x;
          let tx0 = min(i32(floor(max(loX, 0.0) * (1.0 / 16.0))), i32(tilesX));
          let tx1 = select(-1, min(i32(floor(hiX * (1.0 / 16.0))), i32(tilesX) - 1), hiX > 0.0);
          let r0 = u32(floor(max(loY, 0.0) * (1.0 / 16.0)));
          let r1 = min(u32(floor(max(hiY, 0.0) * (1.0 / 16.0))), tilesY - 1u);
          localR0 = min(localR0, r0);
          localR1 = max(localR1, r1);
          for (var r = r0; r <= r1; r++) {
            atomicMin(&rowMinX[r], tx0);
            atomicMax(&rowMaxX[r], tx1);
          }
        }
        if (localR0 <= localR1) {
          atomicMin(&wgRowMin, localR0);
          atomicMax(&wgRowMax, localR1);
        }
        workgroupBarrier();
        let rStart = atomicLoad(&wgRowMin);
        let rEnd = atomicLoad(&wgRowMax);
        if (rStart <= rEnd) {
          let laneX = lid & 15u;
          let laneY = lid >> 4u;
          for (var r = rStart + laneY; r <= rEnd; r += 4u) {
            let a = max(atomicLoad(&rowMinX[r]), 0);
            let b = min(atomicLoad(&rowMaxX[r]), i32(tilesX) - 1);
            if (a <= b) {
              let rowBase = r * tilesX;
              for (var tx = u32(a) + laneX; tx <= u32(b); tx += 16u) {
                let tidx = rowBase + tx;
                let prev = atomicOr(&tileMask[tidx * words + wordOff], bit);
                if (prev == 0u) {
                  atomicOr(&tileSummary[tidx * sumWords + sumOff], sumBit);
                }
              }
            }
          }
        }
      } else {
        var lo = vec2<f32>(1e30, 1e30);
        var hi = vec2<f32>(-1e30, -1e30);
        for (var i = lid; i < cmd.vertCount; i += 64u) {
          let p = screenPts[cmd.vertStart + i];
          lo = min(lo, p); hi = max(hi, p);
        }
        wgMinX[lid] = lo.x; wgMinY[lid] = lo.y;
        wgMaxX[lid] = hi.x; wgMaxY[lid] = hi.y;
        workgroupBarrier();
        for (var s = 32u; s > 0u; s >>= 1u) {
          if (lid < s) {
            wgMinX[lid] = min(wgMinX[lid], wgMinX[lid + s]);
            wgMinY[lid] = min(wgMinY[lid], wgMinY[lid + s]);
            wgMaxX[lid] = max(wgMaxX[lid], wgMaxX[lid + s]);
            wgMaxY[lid] = max(wgMaxY[lid], wgMaxY[lid + s]);
          }
          workgroupBarrier();
        }
        let boxLo = vec2<f32>(wgMinX[0], wgMinY[0]) - pad;
        let boxHi = vec2<f32>(wgMaxX[0], wgMaxY[0]) + pad;
        if (boxHi.x <= 0.0 || boxLo.x >= W || boxHi.y <= 0.0 || boxLo.y >= H) { return; }
        let tx0 = u32(floor(max(boxLo.x, 0.0) * (1.0 / 16.0)));
        let ty0 = u32(floor(max(boxLo.y, 0.0) * (1.0 / 16.0)));
        let tx1 = min(u32(floor(max(boxHi.x, 0.0) * (1.0 / 16.0))), tilesX - 1u);
        let ty1 = min(u32(floor(max(boxHi.y, 0.0) * (1.0 / 16.0))), tilesY - 1u);
        let spanX = tx1 - tx0 + 1u;
        let area = spanX * (ty1 - ty0 + 1u);
        for (var k = lid; k < area; k += 64u) {
          let ty = ty0 + k / spanX;
          let tx = tx0 + k % spanX;
          let tidx = ty * tilesX + tx;
          let prev = atomicOr(&tileMask[tidx * words + wordOff], bit);
          if (prev == 0u) {
            atomicOr(&tileSummary[tidx * sumWords + sumOff], sumBit);
          }
        }
      }
    }
  `;
  }

  const blitCode=`
    @group(0) @binding(0) var img: texture_2d<f32>;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
      let x = select(-1.0, 3.0, i == 1u);
      let y = select(-1.0, 3.0, i == 2u);
      return vec4<f32>(x, y, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
      return textureLoad(img, vec2<i32>(p.xy), 0);
    }
  `;

  function makeRasterCode(frameStruct,storageFmt,maskBitWords){
    return `
      ${frameStruct}
      struct CmdMeta {
        pathId: u32,
        tag: u32,
        edgeStart: u32,
        edgeCount: u32,
        strokeWidth: f32,
        vertStart: u32,
        vertCount: u32,
        pad0: u32,
      };
      @group(0) @binding(0) var<uniform> frame: Frame;
      @group(0) @binding(1) var<storage, read> materials: array<vec4<f32>>;
      @group(0) @binding(2) var<storage, read> screenPts: array<vec2<f32>>;
      @group(0) @binding(3) var<storage, read> edges: array<vec2<u32>>;
      @group(0) @binding(4) var<storage, read> cmdMeta: array<CmdMeta>;
      @group(0) @binding(5) var<storage, read> tileMask: array<u32>;
      @group(0) @binding(6) var<storage, read> tileSummary: array<u32>;
      @group(0) @binding(7) var<storage, read> lastChild: array<u32>;
      @group(0) @binding(8) var outTex: texture_storage_2d<${storageFmt}, write>;

      var<workgroup> sharedEdges: array<vec4<f32>, 256>;
      var<workgroup> edgeCountWG: atomic<u32>;
      var<workgroup> rowBackdrop: array<atomic<i32>, 16>;
      var<workgroup> fullBackdrop: atomic<i32>;
      var<workgroup> activeMasks: array<atomic<u32>, ${maskBitWords}>;
      var<workgroup> activeMasksUniform: array<u32, ${maskBitWords}>;

      fn inverseTransform(m: vec4<f32>, v: vec2<f32>) -> vec2<f32> {
        return mat2x2<f32>(vec2<f32>(m.w, -m.y), vec2<f32>(-m.z, m.x)) * v / (m.x * m.w - m.y * m.z);
      }

      fn evalArea(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
        let d = b - a;
        let ady = abs(d.y);
        if (ady < 1e-20) { return 0.0; }
        let invY = 1.0 / d.y;
        let t0 = clamp((p.y - a.y) * invY, 0.0, 1.0);
        let t1 = clamp((p.y + 1.0 - a.y) * invY, 0.0, 1.0);
        let dt = abs(t1 - t0);
        if (dt == 0.0) { return 0.0; }
        let x0 = a.x - p.x + d.x * t0;
        let x1 = a.x - p.x + d.x * t1;
        let l = min(x0, x1);
        let r = max(x0, x1);
        let len = r - l;
        let ca = clamp(l, 0.0, 1.0);
        let cb = clamp(r, 0.0, 1.0);
        let integral = 0.5 * (cb - ca) * (cb + ca) + clamp(r - 1.0, 0.0, len);
        let avg = select(0.5 * (ca + cb), integral / max(len, 0.0001), len > 0.0001);
        return avg * dt * d.y;
      }

      fn evalStroke(pixel: vec2<f32>, a: vec2<f32>, b: vec2<f32>, m: vec4<f32>, radius: f32) -> f32 {
        let invS = 1.0 / frame.camera.x;
        let d = inverseTransform(m, (b - a) * invS);
        let p = inverseTransform(m, (pixel - a) * invS);
        let q = p - d * clamp(dot(p, d) / max(1e-20, dot(d, d)), 0.0, 1.0);
        let r = length(q);
        let normal = select(vec2<f32>(1.0, 0.0), q / r, r > 0.0);
        let units = length(inverseTransform(m.xzyw, normal)) * invS;
        return clamp(0.5 + (radius - r) / units, 0.0, 1.0);
      }

      fn colorAt(base: u32, header: vec4<f32>, p: vec2<f32>) -> vec4<f32> {
        var color: vec4<f32>;
        if (header.y == 0.0) {
          color = floor(materials[base + 5u] + 0.5);
        } else {
          let q = materials[base + 3u];
          let x = p - q.xy;
          var t = 0.0;
          if (header.y == 1.0) {
            let v = q.zw - q.xy;
            let len = dot(v, v);
            if (len == 0.0) { return vec4<f32>(0.0); }
            t = dot(x, v) / len;
          } else {
            let endv = materials[base + 4u].xy;
            let v = vec2<f32>(q.w, endv.x) - q.xy;
            let r = max(q.z, 0.0);
            let dr = max(endv.y, 0.0) - r;
            let a = dot(v, v) - dr * dr;
            let b = dot(x, v) + r * dr;
            let c = dot(x, x) - r * r;
            let disc = b * b - a * c;
            if (disc < 0.0) { return vec4<f32>(0.0); }
            if (abs(a) < 1e-12) {
              if (b == 0.0) { return vec4<f32>(0.0); }
              t = c / (2.0 * b);
            } else {
              let d = sqrt(disc);
              let lo = (b - d) / a;
              let hi = (b + d) / a;
              t = max(lo, hi);
              if (r + dr * t < 0.0) { t = min(lo, hi); }
            }
            if (r + dr * t < 0.0) { return vec4<f32>(0.0); }
          }
          let index = u32(header.z);
          color = floor(materials[index] + 0.5);
          var start = materials[index + 1u].x;
          let count = u32(header.w);
          for (var i = 1u; i < count; i++) {
            let next = floor(materials[index + 2u * i] + 0.5);
            let stopEnd = materials[index + 2u * i + 1u].x;
            if (t < stopEnd) {
              color = mix(color, next, clamp((t - start) / max(stopEnd - start, 1e-12), 0.0, 1.0));
              break;
            }
            start = stopEnd; color = next;
          }
        }
        color = clamp(color, vec4<f32>(0.0), vec4<f32>(255.0)) * (1.0 / 255.0);
        color.a *= clamp(header.x, 0.0, 1.0);
        return vec4<f32>(color.rgb * color.a, color.a);
      }

      @compute @workgroup_size(16, 16, 1)
      fn cs_raster_tiles(
        @builtin(workgroup_id) wid: vec3<u32>,
        @builtin(local_invocation_id) lidv: vec3<u32>,
        @builtin(local_invocation_index) lid: u32
      ) {
        let tileX = wid.x;
        let tileY = wid.y;
        let tileIdx = tileY * frame.dims.z + tileX;
        let px = tileX * 16u + lidv.x;
        let py = tileY * 16u + lidv.y;
        let inBounds = px < frame.dims.x && py < frame.dims.y;
        let tileX0 = f32(tileX * 16u);
        let tileY0 = f32(tileY * 16u);
        let pixelOrigin = vec2<f32>(f32(px), f32(py));
        let pixelCenter = pixelOrigin + 0.5;
        let tileBase = tileIdx * frame.counts.y;
        let sumBase = tileIdx * frame.extra.z;
        let sumWords = frame.extra.z;

        if (lid < ${maskBitWords}u) { atomicStore(&activeMasks[lid], 0u); activeMasksUniform[lid] = 0u; }
        workgroupBarrier();
        var dest = vec4<f32>(0.0);
        var clipA = vec3<f32>(0.0);
        var clipId: u32 = 0u;

        for (var sw = 0u; sw < sumWords; sw++) {
          var sbits = tileSummary[sumBase + sw];
          while (sbits != 0u) {
            let sb = countTrailingZeros(sbits);
            sbits &= sbits - 1u;
            let w = (sw << 5u) | sb;
            var bits = tileMask[tileBase + w];
            while (bits != 0u) {
              let b = countTrailingZeros(bits);
              bits &= bits - 1u;
              let cmdIdx = (w << 5u) | b;
              let cmd = cmdMeta[cmdIdx];
              let tag = cmd.tag;
              let depth = tag & 3u;
              let parent = (tag >> 2u) & 0x3fffu;
              let maskId = tag >> 16u;

              // Workgroup-wide clip skip: if parent mask never hit any pixel in this tile, skip entirely!
              if (depth != 0u && (workgroupUniformLoad(&activeMasksUniform[parent >> 5u]) & (1u << (parent & 31u))) == 0u) {
                continue;
              }

              let base = cmd.pathId * STRIDE;
              let isLine = cmd.strokeWidth > 0.0;
              let m = materials[base];
              let pad = select(vec2<f32>(0.0), frame.camera.x * 0.5 * cmd.strokeWidth * vec2<f32>(length(m.xz), length(m.yw)) + 0.5, isLine);

              workgroupBarrier();
              if (lid < 16u) { atomicStore(&rowBackdrop[lid], 0); }
              if (lid == 0u) { atomicStore(&fullBackdrop, 0); atomicStore(&edgeCountWG, 0u); }
              var winding = 0.0;

              for (var eb = 0u; eb < cmd.edgeCount; eb += 256u) {
                if (eb > 0u) {
                  workgroupBarrier();
                  if (lid == 0u) { atomicStore(&edgeCountWG, 0u); }
                }
                workgroupBarrier();
                let ei = eb + lid;
                if (ei < cmd.edgeCount) {
                  let e = edges[cmd.edgeStart + ei];
                  let p0 = screenPts[e.x];
                  let p1 = screenPts[e.y];
                  if (isLine) {
                    if (max(p0.x, p1.x) + pad.x > tileX0 && min(p0.x, p1.x) - pad.x < tileX0 + 16.0 &&
                        max(p0.y, p1.y) + pad.y > tileY0 && min(p0.y, p1.y) - pad.y < tileY0 + 16.0) {
                      let slot = atomicAdd(&edgeCountWG, 1u);
                      sharedEdges[slot] = vec4<f32>(p0, p1);
                    }
                  } else if (p0.y != p1.y) {
                    let minY = min(p0.y, p1.y);
                    let maxY = max(p0.y, p1.y);
                    if (maxY > tileY0 && minY < tileY0 + 16.0 && max(p0.x, p1.x) > tileX0) {
                      if (min(p0.x, p1.x) >= tileX0 + 16.0) {
                        if (minY <= tileY0 && maxY >= tileY0 + 16.0) {
                          atomicAdd(&fullBackdrop, select(-1, 1, p1.y > p0.y));
                        } else {
                          let r0 = u32(max(floor(minY - tileY0), 0.0));
                          let r1 = min(u32(floor(max(maxY - tileY0, 0.0))), 15u);
                          for (var r = r0; r <= r1; r++) {
                            let ry = tileY0 + f32(r);
                            let dy = clamp(p1.y - ry, 0.0, 1.0) - clamp(p0.y - ry, 0.0, 1.0);
                            atomicAdd(&rowBackdrop[r], i32(round(dy * 16777216.0)));
                          }
                        }
                      } else {
                        let slot = atomicAdd(&edgeCountWG, 1u);
                        sharedEdges[slot] = vec4<f32>(p0, p1);
                      }
                    }
                  }
                }
                workgroupBarrier();
                let nShared = atomicLoad(&edgeCountWG);
                if (inBounds && nShared > 0u) {
                  if (isLine) {
                    let radius = 0.5 * cmd.strokeWidth;
                    for (var k = 0u; k < nShared; k++) {
                      let seg = sharedEdges[k];
                      if (pixelCenter.x >= min(seg.x, seg.z) - pad.x && pixelCenter.x <= max(seg.x, seg.z) + pad.x &&
                          pixelCenter.y >= min(seg.y, seg.w) - pad.y && pixelCenter.y <= max(seg.y, seg.w) + pad.y) {
                        winding = max(winding, evalStroke(pixelCenter, seg.xy, seg.zw, m, radius));
                      }
                    }
                  } else {
                    for (var k = 0u; k < nShared; k++) {
                      let seg = sharedEdges[k];
                      winding += evalArea(pixelOrigin, seg.xy, seg.zw);
                    }
                  }
                }
              }

              if (inBounds) {
                if (!isLine) {
                  winding += f32(atomicLoad(&fullBackdrop)) + f32(atomicLoad(&rowBackdrop[lidv.y])) * (1.0 / 16777216.0);
                }
                var cov = min(abs(winding), 1.0);
                if (cov > 0.00001) {
                  var keep = true;
                  if (depth != 0u) {
                    if (clipId < parent || clipId > lastChild[parent]) { keep = false; }
                    else { cov *= clipA[depth - 1u]; }
                  }
                  if (keep && cov > 0.00001) {
                    if (maskId != 0u) {
                      clipA[depth] = cov;
                      clipId = maskId;
                      atomicOr(&activeMasks[maskId >> 5u], 1u << (maskId & 31u));
                    } else {
                      let header = materials[base + 2u];
                      if (header.x > 0.00001) {
                        var local = vec2<f32>(0.0);
                        if (header.y != 0.0) {
                          let world = (pixelCenter - frame.camera.yz) / frame.camera.x;
                          local = inverseTransform(m, world - materials[base + 1u].xy);
                        }
                        let src = colorAt(base, header, local) * cov;
                        dest = src + dest * (1.0 - src.a);
                      }
                    }
                  }
                }
              }
              if (maskId != 0u) {
                workgroupBarrier();
                if (lid == 0u) { activeMasksUniform[maskId >> 5u] = atomicLoad(&activeMasks[maskId >> 5u]); }
                workgroupBarrier();
              }
            }
          }
        }
        if (inBounds) {
          textureStore(outTex, vec2<u32>(px, py), dest);
        }
      }
    `;
  }

  let sharedState=null,devicePromise=null;
  async function getDevice(){
    if(sharedState)return sharedState;
    if(!navigator.gpu)throw Error('WebGPU unavailable');
    if(!devicePromise){
      devicePromise=(async()=>{
        const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
        if(!adapter)throw Error('WebGPU adapter unavailable');
        const requiredFeatures=[];
        if(adapter.features.has('bgra8unorm-storage'))requiredFeatures.push('bgra8unorm-storage');
        const device=await adapter.requestDevice({requiredFeatures});
        const state={device,adapter,basePipes:null,rasterPipes:new Map(),blitPipes:new Map()};
        device.lost.then(()=>{sharedState=devicePromise=null;});
        sharedState=state;
        return state;
      })().catch(e=>{devicePromise=null;throw e});
    }
    return devicePromise;
  }

  function getPipelines(state,stride,format,storageFmt,maskBitWords,canDirectStore){
    const {device}=state;
    const frameStruct=makeFrameStruct(stride);
    if(!state.basePipes){
      const deformMod=device.createShaderModule({code:makeDeformCode(frameStruct)});
      const evalMod=device.createShaderModule({code:makeEvalCode(frameStruct)});
      const binMod=device.createShaderModule({code:makeBinCode(frameStruct)});
      state.basePipes=Promise.all([
        device.createComputePipelineAsync({layout:'auto',compute:{module:deformMod,entryPoint:'cs_properties'}}),
        device.createComputePipelineAsync({layout:'auto',compute:{module:deformMod,entryPoint:'cs_controls'}}),
        device.createComputePipelineAsync({layout:'auto',compute:{module:evalMod,entryPoint:'cs_eval_verts'}}),
        device.createComputePipelineAsync({layout:'auto',compute:{module:binMod,entryPoint:'cs_bin_paths'}})
      ]).catch(e=>{state.basePipes=null;throw e});
    }
    const rasterKey=storageFmt+':'+maskBitWords;
    let rasterPromise=state.rasterPipes.get(rasterKey);
    if(!rasterPromise){
      const rasterMod=device.createShaderModule({code:makeRasterCode(frameStruct,storageFmt,maskBitWords)});
      rasterPromise=device.createComputePipelineAsync({
        layout:'auto',compute:{module:rasterMod,entryPoint:'cs_raster_tiles'}
      }).catch(e=>{state.rasterPipes.delete(rasterKey);throw e});
      state.rasterPipes.set(rasterKey,rasterPromise);
    }
    let blitPromise=Promise.resolve(null);
    if(!canDirectStore){
      blitPromise=state.blitPipes.get(format);
      if(!blitPromise){
        const blitMod=device.createShaderModule({code:blitCode});
        blitPromise=device.createRenderPipelineAsync({
          layout:'auto',
          vertex:{module:blitMod,entryPoint:'vs'},
          fragment:{module:blitMod,entryPoint:'fs',targets:[{format}]},
          primitive:{topology:'triangle-list'}
        }).catch(e=>{state.blitPipes.delete(format);throw e});
        state.blitPipes.set(format,blitPromise);
      }
    }
    return Promise.all([state.basePipes,rasterPromise,blitPromise]);
  }

  async function create(canvas,model,options={}){
    const gpuModel=getGPUModel();
    const state=await getDevice();
    const {device,adapter}=state;
    const {width:artW,height:artH,paths}=model.art;
    const pathCount=paths.length;
    const format=navigator.gpu.getPreferredCanvasFormat();
    const canDirectStore=!options.preserve&&(format==='rgba8unorm'||(format==='bgra8unorm'&&adapter.features.has('bgra8unorm-storage')));
    const ctx=canvas.getContext('webgpu');
    if(!ctx)throw Error('WebGPU canvas context unavailable');
    const canvasUsage=GPUTextureUsage.RENDER_ATTACHMENT|(canDirectStore?GPUTextureUsage.STORAGE_BINDING:0)|(options.preserve?GPUTextureUsage.COPY_SRC:0);
    ctx.configure({device,format,alphaMode:'premultiplied',usage:canvasUsage});

    const data=gpuModel.channels(model);
    const offsets=data.offsets;
    const input=gpuModel.inputs(data);
    const commands=gpuModel.commands(paths,offsets);
    const propsCount=data.props.length/8;
    const pointsCount=data.points.length/4;
    const cmdCount=commands.length;
    const cmdWords=Math.ceil(cmdCount/32);
    const summaryWords=Math.ceil(cmdWords/32);
    const stats={renderer:'webgpu',backend:'webgpu',staticBytes:0,targetBytes:0,driverBytes:input.data.byteLength,frames:0,drawCalls:0};

    // Pack contour vertices, edge index pairs, command metadata, and clip interval tree.
    // Deduplicate contour vertices/edges across repeated mask commands.
    let vertCount=0,totalEdges=0;
    const seenPath=new Uint8Array(pathCount);
    for(let ci=0;ci<cmdCount;ci++){
      const {id,rings,width:lineWidth}=commands[ci];
      if(seenPath[id])continue;
      seenPath[id]=1;
      for(let ri=0;ri<rings.length;ri++){
        const {vertices,closed}=rings[ri],n=vertices.length;
        vertCount+=n;
        totalEdges+=closed||!lineWidth?n:Math.max(0,n-1);
      }
    }
    const vertRefs=new Float32Array(vertCount*2);
    const edges=new Uint32Array(totalEdges*2);
    const packedByPath=new Array(pathCount);
    const cmdMetaU32=new Uint32Array(cmdCount*8);
    const cmdMetaF32=new Float32Array(cmdMetaU32.buffer);
    let maskId=0,vCursor=0,eCursor=0;
    const clips=[0];
    const lastChildArr=[0];
    for(let ci=0;ci<cmdCount;ci++){
      const {id,mask,depth,rings,width:lineWidth}=commands[ci];
      let curMask=0;
      if(mask){
        curMask=++maskId;
        clips[depth+1]=curMask;
        lastChildArr[curMask]=curMask;
        for(let i=1;i<=depth+1;i++)lastChildArr[clips[i]]=curMask;
      }
      const parent=depth?clips[depth]:0;
      const tag=(depth&3)|((parent&0x3fff)<<2)|((curMask&0xffff)<<16);
      let geom=packedByPath[id];
      if(!geom){
        const vertStart=vCursor;
        const edgeStart=eCursor;
        for(let ri=0;ri<rings.length;ri++){
          const {vertices,closed}=rings[ri];
          const rStart=vCursor,n=vertices.length;
          for(let j=0;j<n;j++){
            const v=vertices[j],vo=(vCursor++)*2;
            vertRefs[vo]=v[0];vertRefs[vo+1]=v[1];
          }
          const end=closed||!lineWidth?n:n-1;
          for(let j=0;j<end;j++){
            const eo=(eCursor++)*2;
            edges[eo]=rStart+j;edges[eo+1]=rStart+((j+1)%n);
          }
        }
        geom={vertStart,vertCount:vCursor-vertStart,edgeStart,edgeCount:eCursor-edgeStart};
        packedByPath[id]=geom;
      }
      const o=ci*8;
      cmdMetaU32[o]=id;
      cmdMetaU32[o+1]=tag;
      cmdMetaU32[o+2]=geom.edgeStart;
      cmdMetaU32[o+3]=geom.edgeCount;
      cmdMetaF32[o+4]=lineWidth||0;
      cmdMetaU32[o+5]=geom.vertStart;
      cmdMetaU32[o+6]=geom.vertCount;
      cmdMetaU32[o+7]=0;
    }
    const lastChild=new Uint32Array(Math.max(4,lastChildArr.length));
    lastChild.set(lastChildArr);
    const maskBitWords=Math.max(1,Math.ceil((maskId+1)/32));

    const buffers=[];
    function makeBuffer(typedOrBytes,usage,isStatic=true){
      const isView=ArrayBuffer.isView(typedOrBytes);
      const rawSize=isView?typedOrBytes.byteLength:typedOrBytes;
      const size=Math.max(16,(rawSize+15)&~15);
      const buf=device.createBuffer({size,usage:usage|(isView?GPUBufferUsage.COPY_DST:0)});
      if(isView){
        const src=new Uint8Array(typedOrBytes.buffer,typedOrBytes.byteOffset,typedOrBytes.byteLength);
        if(rawSize===size)device.queue.writeBuffer(buf,0,src);
        else{
          const padded=new Uint8Array(size);padded.set(src);
          device.queue.writeBuffer(buf,0,padded);
        }
      }
      buffers.push(buf);
      if(isStatic)stats.staticBytes+=size;else stats.targetBytes+=size;
      return buf;
    }

    const driversBuf=makeBuffer(Math.max(16,input.data.byteLength),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,false);
    const frameBuf=makeBuffer(64,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,false);
    const linksBuf=makeBuffer(data.links.length?data.links:new Int32Array(4),GPUBufferUsage.STORAGE);
    const packedXYBuf=makeBuffer(data.ints.length?new Uint32Array(data.ints.buffer,data.ints.byteOffset,data.ints.byteLength/4):new Uint32Array(4),GPUBufferUsage.STORAGE);
    const floatsBuf=makeBuffer(data.floats.length?data.floats:new Float32Array(4),GPUBufferUsage.STORAGE);
    const propsRestBuf=makeBuffer(data.props,GPUBufferUsage.STORAGE);
    const pointsRestBuf=makeBuffer(data.points,GPUBufferUsage.STORAGE);
    const vertRefsBuf=makeBuffer(vertRefs.length?vertRefs:new Float32Array(4),GPUBufferUsage.STORAGE);
    const edgesBuf=makeBuffer(edges.length?edges:new Uint32Array(4),GPUBufferUsage.STORAGE);
    const cmdMetaBuf=makeBuffer(cmdMetaU32,GPUBufferUsage.STORAGE);
    const lastChildBuf=makeBuffer(lastChild,GPUBufferUsage.STORAGE);

    const materialsBuf=makeBuffer(propsCount*16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC,false);
    const controlsBuf=makeBuffer(pointsCount*8,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC,false);
    const screenPtsBuf=makeBuffer(Math.max(1,vertCount)*8,GPUBufferUsage.STORAGE,false);
    const baseTargetBytes=stats.targetBytes;

    const storageFmt=canDirectStore?format:'rgba8unorm';
    const [[propsPipe,controlsPipe,evalPipe,binPipe],rasterPipe,blitPipe]=
      await getPipelines(state,gpuModel.stride,format,storageFmt,maskBitWords,canDirectStore);

    const propsBG=device.createBindGroup({layout:propsPipe.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:frameBuf}},
      {binding:1,resource:{buffer:driversBuf}},
      {binding:2,resource:{buffer:linksBuf}},
      {binding:4,resource:{buffer:floatsBuf}},
      {binding:5,resource:{buffer:propsRestBuf}},
      {binding:7,resource:{buffer:materialsBuf}},
    ]});
    const controlsBG=device.createBindGroup({layout:controlsPipe.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:frameBuf}},
      {binding:1,resource:{buffer:driversBuf}},
      {binding:2,resource:{buffer:linksBuf}},
      {binding:3,resource:{buffer:packedXYBuf}},
      {binding:4,resource:{buffer:floatsBuf}},
      {binding:6,resource:{buffer:pointsRestBuf}},
      {binding:7,resource:{buffer:materialsBuf}},
      {binding:8,resource:{buffer:controlsBuf}},
    ]});
    const evalBG=device.createBindGroup({layout:evalPipe.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:frameBuf}},
      {binding:1,resource:{buffer:controlsBuf}},
      {binding:2,resource:{buffer:vertRefsBuf}},
      {binding:3,resource:{buffer:screenPtsBuf}},
    ]});

    let curW=0,curH=0,tilesX=0,tilesY=0,tileMaskBuf=null,tileSumBuf=null,binBG=null,outTex=null,outView=null,rasterBG=null,blitBG=null;
    let directBGs=new WeakMap();
    const frameU32=new Uint32Array(16),frameF32=new Float32Array(frameU32.buffer);
    const prevDrivers=new Float32Array(input.data.length);
    let hasPrevPose=false,hasPrevFrame=false,prevW=0,prevH=0,prevS=0,prevTx=0,prevTy=0;

    function resize(W,H){
      curW=W;curH=H;hasPrevFrame=false;
      directBGs=new WeakMap();
      tilesX=Math.ceil(W/16);tilesY=Math.ceil(H/16);
      tileMaskBuf?.destroy();tileSumBuf?.destroy();
      const maskBytes=Math.max(16,tilesX*tilesY*cmdWords*4);
      const sumBytes=Math.max(16,tilesX*tilesY*summaryWords*4);
      tileMaskBuf=device.createBuffer({size:maskBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
      tileSumBuf=device.createBuffer({size:sumBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
      binBG=device.createBindGroup({layout:binPipe.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:frameBuf}},
        {binding:1,resource:{buffer:materialsBuf}},
        {binding:2,resource:{buffer:screenPtsBuf}},
        {binding:3,resource:{buffer:edgesBuf}},
        {binding:4,resource:{buffer:cmdMetaBuf}},
        {binding:5,resource:{buffer:tileMaskBuf}},
        {binding:6,resource:{buffer:tileSumBuf}},
      ]});
      let texBytes=0;
      if(!canDirectStore){
        outTex?.destroy();
        outTex=device.createTexture({size:[W,H],format:'rgba8unorm',
          usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});
        outView=outTex.createView();
        texBytes=W*H*4;
        rasterBG=device.createBindGroup({layout:rasterPipe.getBindGroupLayout(0),entries:[
          {binding:0,resource:{buffer:frameBuf}},
          {binding:1,resource:{buffer:materialsBuf}},
          {binding:2,resource:{buffer:screenPtsBuf}},
          {binding:3,resource:{buffer:edgesBuf}},
          {binding:4,resource:{buffer:cmdMetaBuf}},
          {binding:5,resource:{buffer:tileMaskBuf}},
          {binding:6,resource:{buffer:tileSumBuf}},
          {binding:7,resource:{buffer:lastChildBuf}},
          {binding:8,resource:outView},
        ]});
        blitBG=device.createBindGroup({layout:blitPipe.getBindGroupLayout(0),entries:[
          {binding:0,resource:outView},
        ]});
      }
      stats.targetBytes=baseTargetBytes+maskBytes+sumBytes+texBytes;
    }

    function makeRasterBG(view){
      return device.createBindGroup({layout:rasterPipe.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:frameBuf}},
        {binding:1,resource:{buffer:materialsBuf}},
        {binding:2,resource:{buffer:screenPtsBuf}},
        {binding:3,resource:{buffer:edgesBuf}},
        {binding:4,resource:{buffer:cmdMetaBuf}},
        {binding:5,resource:{buffer:tileMaskBuf}},
        {binding:6,resource:{buffer:tileSumBuf}},
        {binding:7,resource:{buffer:lastChildBuf}},
        {binding:8,resource:view},
      ]});
    }

    function writeFrameUniform(W,H,s,tx,ty){
      frameF32[0]=s;frameF32[1]=tx;frameF32[2]=ty;frameF32[3]=s!==0?1/s:0;
      frameU32[4]=W;frameU32[5]=H;frameU32[6]=tilesX;frameU32[7]=tilesY;
      frameU32[8]=cmdCount;frameU32[9]=cmdWords;frameU32[10]=propsCount;frameU32[11]=pointsCount;
      frameU32[12]=vertCount;frameU32[13]=pathCount;frameU32[14]=summaryWords;frameU32[15]=0;
      device.queue.writeBuffer(frameBuf,0,frameU32);
    }

    function encodeDeform(drivers,W,H,s,tx,ty){
      device.queue.writeBuffer(driversBuf,0,drivers);
      writeFrameUniform(W,H,s,tx,ty);
    }

    function drawInputs(drivers,view=[0,0,artW,artH]){
      const W=canvas.width,H=canvas.height;
      if(W<1||H<1)return;
      if(W!==curW||H!==curH)resize(W,H);
      const s=Math.min(W/view[2],H/view[3]);
      const tx=(W-view[2]*s)/2-view[0]*s,ty=(H-view[3]*s)/2-view[1]*s;

      let samePose=hasPrevPose&&drivers.length===prevDrivers.length;
      if(samePose){
        for(let i=0;i<drivers.length;i++){
          if(drivers[i]!==prevDrivers[i]){samePose=false;break;}
        }
      }
      const sameView=hasPrevFrame&&W===prevW&&H===prevH&&s===prevS&&tx===prevTx&&ty===prevTy;
      if(samePose&&sameView){
        stats.drawCalls=0;
        stats.frames++;
        return;
      }

      if(!samePose){
        prevDrivers.set(drivers);hasPrevPose=true;
        device.queue.writeBuffer(driversBuf,0,drivers);
      }
      prevW=W;prevH=H;prevS=s;prevTx=tx;prevTy=ty;hasPrevFrame=true;
      writeFrameUniform(W,H,s,tx,ty);

      const enc=device.createCommandEncoder();
      enc.clearBuffer(tileMaskBuf);
      enc.clearBuffer(tileSumBuf);

      const cp=enc.beginComputePass();
      let calls=0;
      if(!samePose){
        cp.setPipeline(propsPipe);cp.setBindGroup(0,propsBG);
        cp.dispatchWorkgroups(Math.ceil(propsCount/256));
        cp.setPipeline(controlsPipe);cp.setBindGroup(0,controlsBG);
        cp.dispatchWorkgroups(Math.ceil(pointsCount/256));
        calls+=2;
      }
      cp.setPipeline(evalPipe);cp.setBindGroup(0,evalBG);
      cp.dispatchWorkgroups(Math.ceil(vertCount/256));
      cp.setPipeline(binPipe);cp.setBindGroup(0,binBG);
      cp.dispatchWorkgroups(cmdCount);

      const surfaceTex=ctx.getCurrentTexture();
      let bg=rasterBG;
      if(canDirectStore){
        bg=directBGs.get(surfaceTex);
        if(!bg){bg=makeRasterBG(surfaceTex.createView());directBGs.set(surfaceTex,bg);}
      }
      cp.setPipeline(rasterPipe);
      cp.setBindGroup(0,bg);
      cp.dispatchWorkgroups(tilesX,tilesY);
      cp.end();
      calls+=3;

      if(!canDirectStore){
        const rp=enc.beginRenderPass({colorAttachments:[{
          view:surfaceTex.createView(),loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:0}
        }]});
        rp.setPipeline(blitPipe);rp.setBindGroup(0,blitBG);
        rp.draw(3);
        rp.end();
        calls+=1;
      }

      device.queue.submit([enc.finish()]);
      stats.drawCalls=calls;
      stats.frames++;
    }

    function draw(actor,view){drawInputs(input.updateActor(actor),view);}

    async function sync(){await device.queue.onSubmittedWorkDone();}

    async function pixels(){
      const W=curW,H=curH;
      const bpr=((W*4)+255)&~255;
      const readBuf=device.createBuffer({size:bpr*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      const enc=device.createCommandEncoder();
      const srcTex=canDirectStore?ctx.getCurrentTexture():outTex;
      enc.copyTextureToBuffer({texture:srcTex},{buffer:readBuf,bytesPerRow:bpr},[W,H]);
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const mapped=new Uint8Array(readBuf.getMappedRange());
      const out=new Uint8ClampedArray(W*H*4);
      const isBGRA=canDirectStore&&format==='bgra8unorm';
      for(let y=0;y<H;y++){
        const srcRow=y*bpr,dstRow=y*W*4;
        for(let x=0;x<W;x++){
          const si=srcRow+(x<<2),di=dstRow+(x<<2);
          let r=isBGRA?mapped[si+2]:mapped[si];
          let g=mapped[si+1];
          let b=isBGRA?mapped[si]:mapped[si+2];
          const a=mapped[si+3];
          if(a&&a!==255){
            r=r*255/a;g=g*255/a;b=b*255/a;
          }
          out[di]=r;out[di+1]=g;out[di+2]=b;out[di+3]=a;
        }
      }
      readBuf.unmap();readBuf.destroy();
      return out;
    }

    async function inspect(params){
      hasPrevPose=false;hasPrevFrame=false;
      const d=input.update(params);
      encodeDeform(d,curW||512,curH||512,1,0,0);
      const enc=device.createCommandEncoder();
      const cp=enc.beginComputePass();
      cp.setPipeline(propsPipe);cp.setBindGroup(0,propsBG);
      cp.dispatchWorkgroups(Math.ceil(propsCount/256));
      cp.setPipeline(controlsPipe);cp.setBindGroup(0,controlsBG);
      cp.dispatchWorkgroups(Math.ceil(pointsCount/256));
      cp.end();
      const mRead=device.createBuffer({size:propsCount*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      const cRead=device.createBuffer({size:pointsCount*8,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      enc.copyBufferToBuffer(materialsBuf,0,mRead,0,propsCount*16);
      enc.copyBufferToBuffer(controlsBuf,0,cRead,0,pointsCount*8);
      device.queue.submit([enc.finish()]);
      await Promise.all([mRead.mapAsync(GPUMapMode.READ),cRead.mapAsync(GPUMapMode.READ)]);
      const materials=new Float32Array(mRead.getMappedRange()).slice();
      const world=new Float32Array(cRead.getMappedRange()).slice();
      mRead.unmap();mRead.destroy();cRead.unmap();cRead.destroy();
      return {materials,world,offsets};
    }

    function dispose(){
      tileMaskBuf?.destroy();tileSumBuf?.destroy();outTex?.destroy();
      for(const b of buffers)b.destroy();
      buffers.length=0;
      try{ctx.unconfigure()}catch{}
    }

    return {draw,drawInputs,sync,pixels,inspect,dispose,stats};
  }

  return {create,supported:()=>typeof navigator==='object'&&!!navigator?.gpu};
})();
if(typeof module==='object')module.exports=PathRigWebGPU;
