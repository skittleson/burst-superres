const test = require('node:test');
const assert = require('node:assert/strict');
const SR = require('../src/frontend/sr-core.js');

function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Gray random-direction waves up to `fmax` rad/px (π = Nyquist of the ground truth),
// plus two bright bars so there are hard edges too.
function waves(w, h, seed = 1, fmax = 1.5) {
  const r = rng(seed), ws = [];
  for (let i = 0; i < 60; i++) { const a = r() * 6.28, f = 0.05 + r() * fmax; ws.push([f * Math.cos(a), f * Math.sin(a), r() * 6.28, 10 + r() * 20]); }
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 128;
    for (const [fx, fy, ph, a] of ws) v += a * Math.sin(fx * x + fy * y + ph) / 5;
    if ((x > w * 0.3 && x < w * 0.35) || (y > h * 0.6 && y < h * 0.64)) v += 40;
    const o = (y * w + x) * 4;
    data[o] = v; data[o + 1] = v * 0.9 + 10; data[o + 2] = 255 - v; data[o + 3] = 255;
  }
  return { width: w, height: h, data };
}

// Ground truth G seen through an HR warp (rotation `deg` about the centre, then
// shift sx, sy in G pixels), box-downsampled 2×: a synthetic burst frame.
function hrWarp(G, sx, sy, deg = 0) {
  const th = deg * Math.PI / 180, cs = Math.cos(th), sn = Math.sin(th);
  const cx = (G.width - 1) / 2, cy = (G.height - 1) / 2;
  return { a: cs, b: -sn, c: cx - cs * cx + sn * cy + sx, d: sn, e: cs, f: cy - sn * cx - cs * cy + sy };
}
function synthFrame(G, sx, sy, deg = 0) {
  return SR.downsampleBox(SR.resampleRegion(G, { scale: 1, warp: hrWarp(G, sx, sy, deg), width: G.width, height: G.height }), 2);
}
// True ref→frame mapping in half-resolution coordinates: u = (A⁻¹(2x + .5 − t) − .5) / 2.
function trueUV(G, sx, sy, deg, x, y) {
  const W = hrWarp(G, sx, sy, deg), det = W.a * W.e - W.b * W.d;
  const X = 2 * x + 0.5 - W.c, Y = 2 * y + 0.5 - W.f;
  return [((W.e * X - W.b * Y) / det - 0.5) / 2, ((-W.d * X + W.a * Y) / det - 0.5) / 2];
}

test('lanczos3 kernel: 1 at 0, 0 at other integers, 0 outside support', () => {
  assert.equal(SR.lanczos3(0), 1);
  for (const t of [-2, -1, 1, 2, 3, -3, 3.5]) assert.ok(Math.abs(SR.lanczos3(t)) < 1e-12, `t=${t}`);
});

test('resampleRegion at scale 1 with the identity warp is the identity', () => {
  const img = waves(64, 48);
  const out = SR.resampleRegion(img, { scale: 1, width: 64, height: 48 });
  assert.deepEqual(out.data, img.data);
});

test('resampleRegion integer translation moves pixels exactly', () => {
  const img = waves(64, 48);
  const out = SR.resampleRegion(img, { scale: 1, warp: SR.translation(-3, 2), width: 64, height: 48 });
  for (const [x, y] of [[10, 10], [30, 20], [50, 40]]) {
    const o = (y * 64 + x) * 4, i = ((y + 2) * 64 + (x - 3)) * 4;   // out(x) = img(x + t)
    assert.equal(out.data[o], img.data[i]);
  }
});

test('resampleRegion of a region equals the same region of the full render', () => {
  const img = waves(80, 60, 4);
  const warp = { a: 0.999, b: -0.02, c: 1.3, d: 0.02, e: 0.999, f: -0.7 };
  const full = SR.resampleRegion(img, { scale: 2, warp, width: 160, height: 120 });
  const part = SR.resampleRegion(img, { scale: 2, warp, x: 37, y: 51, width: 40, height: 30 });
  for (let r = 0; r < 30; r++) for (let c = 0; c < 40; c++) for (let ch = 0; ch < 3; ch++) {
    assert.ok(Math.abs(part.data[(r * 40 + c) * 4 + ch] - full.data[((r + 51) * 160 + c + 37) * 4 + ch]) <= 1);
  }
});

test('register recovers sub-pixel translations (small image, translation path)', () => {
  const G = waves(480, 360, 7, 0.8);
  const ref = synthFrame(G, 0, 0);
  for (const [sx, sy] of [[0.7, -1.3], [3.25, 2.5], [-5.6, 0.9], [41.4, -27.8]]) {
    const { warp } = SR.register(ref, synthFrame(G, sx, sy));
    assert.ok(Math.abs(warp.c + sx / 2) < 0.02, `c ${warp.c} vs ${-sx / 2}`);
    assert.ok(Math.abs(warp.f + sy / 2) < 0.02, `f ${warp.f} vs ${-sy / 2}`);
  }
});

test('register recovers rotation + shift across the whole frame (affine path)', () => {
  const G = waves(1600, 1200, 21, 0.8);
  const ref = synthFrame(G, 0, 0);
  for (const [sx, sy, deg] of [[13.4, -7.9, 0.4], [-60.2, 31.7, -1.0], [1.1, 0.6, 0]]) {
    const r = SR.register(ref, synthFrame(G, sx, sy, deg));
    assert.ok(r.inliers >= 5, `inliers ${r.inliers}`);
    for (const [x, y] of [[40, 40], [760, 40], [400, 300], [40, 560], [760, 560]]) {
      const [u, v] = SR.applyWarp(r.warp, x, y), [tu, tv] = trueUV(G, sx, sy, deg, x, y);
      assert.ok(Math.hypot(u - tu, v - tv) < 0.05, `${deg}° at (${x},${y}): err ${Math.hypot(u - tu, v - tv).toFixed(3)} px`);
    }
  }
});

test('registerBurst picks the sharpest frame as reference', () => {
  const G = waves(240, 180, 3);
  const sharp = synthFrame(G, 0, 0);
  const blurry = SR.resampleRegion(SR.downsampleBox(G, 4), { scale: 2, width: 120, height: 90 });
  const res = SR.registerBurst([blurry, sharp]);
  assert.equal(res.refIndex, 1);
  assert.deepEqual(res.warps[1], SR.IDENTITY);
});

test('every merge mode of identical, unwarped frames equals the single-frame upscale', () => {
  const f = waves(60, 40, 5);
  const single = SR.resampleRegion(f, { scale: 2, width: 120, height: 80 });
  const warps = [SR.IDENTITY, SR.IDENTITY, SR.IDENTITY];
  for (const mode of SR.MODES) {
    const m = SR.merge([f, f, f], warps, { mode });
    assert.equal(m.width, 120); assert.equal(m.height, 80);
    let maxDiff = 0;
    for (let i = 0; i < m.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(m.data[i] - single.data[i]));
    assert.ok(maxDiff <= 1, `${mode} maxDiff ${maxDiff}`);
  }
});

test('median ignores one corrupted frame; mean does not', () => {
  const f = waves(40, 30, 9);
  const bad = { width: 40, height: 30, data: new Uint8ClampedArray(f.data.length).fill(255) };
  const truth = SR.resampleRegion(f, { scale: 2, width: 80, height: 60 });
  const warps = [SR.IDENTITY, SR.IDENTITY, SR.IDENTITY];
  assert.ok(SR.psnr(SR.merge([f, f, bad], warps, { mode: 'median' }), truth, 4) > 45);
  assert.ok(SR.psnr(SR.merge([f, f, bad], warps, { mode: 'mean' }), truth, 4) < 25);
});

test('median merge removes movers present in under half the frames', () => {
  // 8 frames, flat background; an 8×8 bright "person" slides 3 px per frame so
  // any pixel is covered by at most 3 of 8 frames (under half).
  const w = 40, h = 32, bg = 120;
  const frames = [];
  for (let k = 0; k < 8; k++) {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { d[i * 4] = bg; d[i * 4 + 1] = bg; d[i * 4 + 2] = bg; d[i * 4 + 3] = 255; }
    for (let y = 2 + 3 * k; y < 10 + 3 * k; y++) for (let x = 2 + 3 * k; x < 10 + 3 * k; x++) { const o = (y * w + x) * 4; d[o] = d[o + 1] = d[o + 2] = 255; }
    frames.push({ width: w, height: h, data: d });
  }
  const warps = frames.map(() => SR.IDENTITY);
  const med = SR.merge(frames, warps, { scale: 1, mode: 'median' });
  let medDev = 0;
  for (let i = 0; i < w * h; i++) medDev = Math.max(medDev, Math.abs(med.data[i * 4] - bg));
  assert.ok(medDev <= 2, `median maxDev ${medDev}`);
  // sanity: the mover really is in the frames — a mean merge smears it strongly
  const mean = SR.merge(frames, warps, { scale: 1, mode: 'mean' });
  let meanDev = 0;
  for (let i = 0; i < w * h; i++) meanDev = Math.max(meanDev, Math.abs(mean.data[i * 4] - bg));
  assert.ok(meanDev > 50, `mean maxDev ${meanDev}`);
});

test('select merge equals mean on agreeing frames', () => {
  const f = waves(60, 40, 5);
  const r = rng(11);
  const d = new Uint8ClampedArray(f.data);
  for (let i = 0; i < d.length; i += 4) { const n = r() < 0.5 ? -1 : 1; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  const frame = { width: f.width, height: f.height, data: d };
  const frames = [frame, frame, frame];
  const warps = frames.map(() => SR.IDENTITY);
  const sel = SR.merge(frames, warps, { mode: 'select' }), mean = SR.merge(frames, warps, { mode: 'mean' });
  let maxDiff = 0;
  for (let i = 0; i < sel.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(sel.data[i] - mean.data[i]));
  assert.ok(maxDiff <= 1, `maxDiff ${maxDiff}`);
});

test('select merge drops a small mover present in one of three frames', () => {
  const w = 128, h = 64, bg = 90;
  const flat = () => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) { d[i * 4] = bg; d[i * 4 + 1] = bg; d[i * 4 + 2] = bg; d[i * 4 + 3] = 255; } return { width: w, height: h, data: d }; };
  const frames = [flat(), flat(), flat()];
  // 12×12 bright "mover" in frame 1 only, straddling the x=64 tile border
  for (let y = 26; y < 38; y++) for (let x = 58; x < 70; x++) { const o = (y * w + x) * 4; frames[1].data[o] = frames[1].data[o + 1] = frames[1].data[o + 2] = 255; }
  const warps = frames.map(() => SR.IDENTITY);
  const sel = SR.merge(frames, warps, { scale: 1, mode: 'select' });
  let selDev = 0;
  for (let i = 0; i < w * h; i++) selDev = Math.max(selDev, Math.abs(sel.data[i * 4] - bg));
  assert.ok(selDev <= 2, `select maxDev ${selDev}`);
  // sanity: a mean merge smears the mover strongly
  const mean = SR.merge(frames, warps, { scale: 1, mode: 'mean' });
  let meanDev = 0;
  for (let i = 0; i < w * h; i++) meanDev = Math.max(meanDev, Math.abs(mean.data[i * 4] - bg));
  assert.ok(meanDev > 50, `mean maxDev ${meanDev}`);
});

test('select merge denoises sky-like noise (all tiles agree → w~0 → equals mean)', () => {
  // smooth gradient + per-frame independent noise (σ≈6): noise makes MAD picks
  // random per tile, so pure select leaves speckle; hybrid must collapse to mean
  const w = 96, h = 64;
  const base = (x, y) => 90 + 0.6 * x + 0.4 * y;
  const frames = [];
  for (let k = 0; k < 4; k++) {
    const d = new Uint8ClampedArray(w * h * 4);
    const r = rng(100 + k);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const n = 6 * (r() + r() + r() + r() - 2) / 2;   // ~N(0,6) via Irwin–Hall
      const v = base(x, y) + n, o = (y * w + x) * 4;
      d[o] = d[o + 1] = d[o + 2] = v; d[o + 3] = 255;
    }
    frames.push({ width: w, height: h, data: d });
  }
  const warps = frames.map(() => SR.IDENTITY);
  const sel = SR.merge(frames, warps, { scale: 1, mode: 'select' }), mean = SR.merge(frames, warps, { scale: 1, mode: 'mean' });
  let maxDiff = 0;
  for (let i = 0; i < sel.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(sel.data[i] - mean.data[i]));
  assert.ok(maxDiff <= 2, `maxDiff ${maxDiff}`);
});

test('select merge has no rainbow static on a dark textured burst with per-region disagreement', () => {
  // Real-phone regression: where feathered weight fw > 0 the blend of chosen
  // tiles must be a proper convex bilinear, never extrapolation. A static
  // burst (one mover) must differ from the mean only mildly, everywhere.
  const w = 256, h = 192;   // 4×3 output tiles
  const base = (x, y) => 25 + 0.1 * x + 0.05 * y;   // dark gradient, luma 20-60
  const waves = [[0.5, 0.3], [0.18, 0.6], [0.9, 0.1], [0.35, 0.35]];
  const frames = [];
  for (let k = 0; k < 4; k++) {
    const d = new Uint8ClampedArray(w * h * 4);
    const r = rng(300 + k);
    const jx = 0.15 * (k - 1.5), jy = 0.1 * (k % 2);   // per-frame subpixel jitter via phase shift
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = base(x, y);
      for (const [fx, fy] of waves) v += 12 * Math.sin(fx * (x + jx) + fy * (y + jy));
      v += 5 * (r() + r() + r() + r() - 2) / 2;       // per-frame noise σ≈5
      const o = (y * w + x) * 4;
      d[o] = d[o + 1] = d[o + 2] = v; d[o + 3] = 255;
    }
    frames.push({ width: w, height: h, data: d });
  }
  // 16×16 bright mover in frame 1 only, centered on a tile centre (224,160)
  for (let y = 152; y < 168; y++) for (let x = 216; x < 232; x++) { const o = (y * w + x) * 4; frames[1].data[o] = frames[1].data[o + 1] = frames[1].data[o + 2] = 200; }
  const warps = frames.map(() => SR.IDENTITY);
  const sel = SR.merge(frames, warps, { scale: 1, mode: 'select' }), mean = SR.merge(frames, warps, { scale: 1, mode: 'mean' });
  let static_ = 0;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const d = Math.max(Math.abs(sel.data[o] - mean.data[o]), Math.abs(sel.data[o + 1] - mean.data[o + 1]), Math.abs(sel.data[o + 2] - mean.data[o + 2]));
    if (d > 60) static_++;
  }
  assert.equal(static_, 0, `static pixels ${static_}`);
  // mover still dropped: select output at the mover stays within the envelope
  // of the frames that don't carry it (mean smears it — covered by existing tests)
  let selMax = 0, envMax = 0;
  for (let y = 156; y < 164; y++) for (let x = 220; x < 228; x++) {
    const o = (y * w + x) * 4;
    selMax = Math.max(selMax, sel.data[o]);
    envMax = Math.max(envMax, frames[0].data[o], frames[2].data[o], frames[3].data[o]);
  }
  assert.ok(selMax <= envMax + 10, `select max at mover ${selMax} vs envelope ${envMax}`);
});

test('select merge stays fast on a 1024×768 burst', () => {
  const G = waves(512, 384, 17);
  const frames = [G, G, G];
  const warps = frames.map(() => SR.IDENTITY);
  SR.merge(frames, warps, { mode: 'median' });                              // warm
  const t0 = Date.now();
  SR.merge(frames, warps, { mode: 'select' });
  const dt = Date.now() - t0;
  assert.ok(dt < 3000, `select took ${dt} ms`);
});

test('pairwise of 4 frames ≈ mean (it is a mean with 8-bit rounding between stages)', () => {
  const G = waves(240, 180, 13);
  const shifts = [[0, 0], [1.2, -0.4], [-0.6, 0.9], [0.3, 1.5]];
  const frames = shifts.map(([x, y]) => synthFrame(G, x, y));
  const warps = shifts.map(([x, y]) => SR.translation(-x / 2, -y / 2));
  const mean = SR.merge(frames, warps, { mode: 'mean' }), pw = SR.merge(frames, warps, { mode: 'pairwise' });
  assert.ok(SR.psnr(mean, pw, 8) > 48);
});

function burstPsnr(G, shots, mode) {
  const frames = shots.map(([sx, sy, deg]) => synthFrame(G, sx, sy, deg));
  if (mode === 'single') return SR.psnr(SR.resampleRegion(frames[0], { scale: 2, width: G.width, height: G.height }), G, 12);
  const reg = SR.registerBurst(frames, () => {}, { refIndex: 0 });
  return SR.psnr(SR.merge(frames, reg.warps, { mode }), G, 12);
}

test('registered mean of 4 shifted + rotated frames beats a single upscaled frame', () => {
  const G = waves(1200, 900, 11, 1.5);
  const shots = [[0, 0, 0], [1.2, -0.6, 0.3], [-1.6, 2.2, -0.2], [2.6, 0.8, 0.15]];
  const single = burstPsnr(G, shots, 'single'), mean = burstPsnr(G, shots, 'mean');
  assert.ok(mean > single + 0.3, `mean ${mean.toFixed(2)} dB vs single ${single.toFixed(2)} dB`);
});

test('compareToSingle: zero for identical frames, non-zero once frames differ', () => {
  const f = waves(80, 60, 5);
  const same = SR.compareToSingle(SR.merge([f, f], [SR.IDENTITY, SR.IDENTITY]), f);
  assert.ok(same.meanAbs < 0.5 && same.pctOver === 0, JSON.stringify(same));
  const bad = { width: 80, height: 60, data: new Uint8ClampedArray(f.data.length).fill(255) };
  const diff = SR.compareToSingle(SR.merge([f, bad], [SR.IDENTITY, SR.IDENTITY]), f);
  assert.ok(diff.meanAbs > 20 && diff.pctOver > 50, JSON.stringify(diff));
});

// ---- local alignment (handheld) ----

// Smooth non-affine displacement D (px) and a field object that renders it.
const wobbleD = (x, y, A) => [A * Math.sin(x / 190) * Math.cos(y / 230), A * Math.cos(x / 170 + 1) * Math.sin(y / 210)];
function wobbleField(w, h, A, T = 16) {
  const nx = Math.ceil(w / T) + 1, ny = Math.ceil(h / T) + 1, n = nx * ny;
  const F = { T, nx, ny, x0: 0, y0: 0, dx: new Float32Array(n), dy: new Float32Array(n), ok: new Uint8Array(n).fill(1) };
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) [F.dx[j * nx + i], F.dy[j * nx + i]] = wobbleD(i * T, j * T, A);
  return F;
}
// frame(y) = G(y + D(y)); the reference point x appears in the frame at y = x - D(y).
const trueFramePoint = (x, y, A) => { let p = [x, y]; for (let k = 0; k < 10; k++) { const d = wobbleD(p[0], p[1], A); p = [x - d[0], y - d[1]]; } return p; };

test('local alignment follows a non-affine wobble that one affine warp cannot', () => {
  const G = waves(1200, 900, 21, 0.8), A = 3;
  const frame = SR.resampleRegion(G, { scale: 1, warp: { ...SR.IDENTITY, field: wobbleField(1200, 900, A) }, width: 1200, height: 900 });
  const local = SR.register(G, frame), affine = SR.register(G, frame, { local: false });
  assert.equal(local.mode, 'local');
  let sse = 0, n = 0;
  for (let y = 100; y < 800; y += 50) for (let x = 100; x < 1100; x += 50) {
    const [u, v] = SR.mapPoint(local.warp, local.warp.field, x, y), [tu, tv] = trueFramePoint(x, y, A);
    sse += (u - tu) ** 2 + (v - tv) ** 2; n++;
  }
  assert.ok(Math.sqrt(sse / n) < 0.15, `true rms ${Math.sqrt(sse / n).toFixed(3)} px`);
  assert.ok(local.err < affine.err, `estimated ${local.err} vs affine ${affine.err}`);
  const pl = SR.psnr(SR.merge([G, frame], [SR.IDENTITY, local.warp], { scale: 1 }), G, 40);
  const pa = SR.psnr(SR.merge([G, frame], [SR.IDENTITY, affine.warp], { scale: 1 }), G, 40);
  assert.ok(pl > pa + 5, `local ${pl.toFixed(2)} dB vs affine ${pa.toFixed(2)} dB`);
});

test('a plain shifted frame keeps the exact affine path (no local field)', () => {
  const G = waves(1600, 1200, 21, 0.8);
  const r = SR.register(synthFrame(G, 0, 0), synthFrame(G, 1.3, -0.7, 0.2));
  assert.equal(r.mode, 'affine');
  assert.equal(r.warp.field, undefined);
  assert.equal(r.verdict, 'good');
});

test('a field with constant displacement renders like the same translation', () => {
  const img = waves(300, 200, 4), T = 16, nx = 21, ny = 15;
  const F = { T, nx, ny, x0: 0, y0: 0, dx: new Float32Array(nx * ny).fill(2.25), dy: new Float32Array(nx * ny).fill(-1.5), ok: new Uint8Array(nx * ny).fill(1) };
  const a = SR.resampleRegion(img, { scale: 2, warp: { ...SR.IDENTITY, field: F }, width: 600, height: 400 });
  const b = SR.resampleRegion(img, { scale: 2, warp: SR.translation(2.25, -1.5), width: 600, height: 400 });
  let maxDiff = 0;
  for (let i = 0; i < a.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a.data[i] - b.data[i]));
  assert.ok(maxDiff <= 1, `maxDiff ${maxDiff}`);
});

test('cells where something moved are left out of the merge (deghosting)', () => {
  const G = waves(1200, 900, 21, 0.8);
  const frame = SR.resampleRegion(G, { scale: 1, warp: { ...SR.IDENTITY, field: wobbleField(1200, 900, 1) }, width: 1200, height: 900 });
  const r = rng(5);
  for (let y = 400; y < 560; y++) for (let x = 500; x < 660; x++) { const o = (y * 1200 + x) * 4; frame.data[o] = frame.data[o + 1] = frame.data[o + 2] = 255 * r(); }
  const reg = SR.register(G, frame);
  assert.equal(reg.mode, 'local');
  assert.ok(reg.badFraction > 0, 'some cells flagged');
  const m = SR.merge([G, frame], [SR.IDENTITY, reg.warp], { scale: 1 });
  const patch = (img) => ({ width: 100, height: 100, data: (() => { const d = new Uint8ClampedArray(100 * 100 * 4); for (let y = 0; y < 100; y++) d.set(img.data.subarray(((430 + y) * 1200 + 530) * 4, ((430 + y) * 1200 + 630) * 4), y * 400); return d; })() });
  assert.ok(SR.psnr(patch(m), patch(G)) > 35, `patch PSNR ${SR.psnr(patch(m), patch(G)).toFixed(1)} dB`);
});

test('mean merge feathers the cell-exclusion mask: no hard step across the cell border', () => {
  const w = 128, h = 64, T = 32, nx = 5, ny = 3;
  const flat = (v) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) { d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255; } return { width: w, height: h, data: d }; };
  const A = flat(100), B = flat(200);                                  // frames 100 levels apart
  // frame B carries a field rejecting the leftmost column of cells
  const F = { T, nx, ny, x0: (T - 1) / 2, y0: (T - 1) / 2, dx: new Float32Array(nx * ny), dy: new Float32Array(nx * ny), ok: new Uint8Array(nx * ny).fill(1) };
  for (let j = 0; j < ny; j++) F.ok[j * nx] = 0;
  const m = SR.merge([A, B], [SR.IDENTITY, { ...SR.IDENTITY, field: F }], { scale: 1, mode: 'mean' });
  // a line across the border of the rejected cell column (cell centre j*nx at x = x0 = 15.5)
  const row = 32;
  const val = (X) => m.data[(row * w + X) * 4];
  let maxStep = 0;
  for (let X = 4; X < 40; X++) maxStep = Math.max(maxStep, Math.abs(val(X + 1) - val(X)));
  // hard 0/1 gating jumps by half the A/B difference (~50) at the cell border;
  // feathering ramps it far below that.
  assert.ok(maxStep < (200 - 100) / 4, `maxStep ${maxStep}`);
  // far inside the rejected region B must still be excluded, far outside averaged
  assert.ok(Math.abs(val(0) - 100) <= 1, `inside rejected ${val(0)}`);
  assert.ok(Math.abs(val(100) - 150) <= 1, `outside ${val(100)}`);
});

test('verdict thresholds: good <= 0.3 px, soft <= 1 px, bad above', () => {
  assert.deepEqual([0, 0.3, 0.31, 1, 1.01].map(SR.verdictFor), ['good', 'good', 'soft', 'soft', 'bad']);
});

test('steady burst with a small mover raises badFraction', () => {
  // dead-steady tripod: identical frames, a 20×20 bright rect in frame 1 only.
  // Affine fits perfectly so only cross-frame consensus can catch it.
  const f = waves(512, 384, 5);
  const frames = [f, f, f, f].map((x) => ({ ...x, data: new Uint8ClampedArray(x.data) }));
  for (let y = 150; y < 170; y++) for (let x = 200; x < 220; x++) { const o = (y * 512 + x) * 4; frames[1].data[o] = frames[1].data[o + 1] = frames[1].data[o + 2] = 255; }
  const reg = SR.registerBurst(frames, () => {}, { refIndex: 0 });
  assert.ok(reg.details[1].badFraction > 0.001, `mover badFraction ${reg.details[1].badFraction}`);
  assert.ok(reg.details[0].badFraction < reg.details[1].badFraction, 'ref should not be flagged');
  assert.ok(reg.details[2].badFraction < reg.details[1].badFraction, 'clean frame 2 should be lower');
  assert.ok(reg.details[3].badFraction < reg.details[1].badFraction, 'clean frame 3 should be lower');
  for (const d of reg.details) assert.equal(d.verdict, 'good', `verdict ${d.verdict}`);
});

test('consensus adds <40% to registerBurst on a 1024×768×4 burst', () => {
  const G = waves(1024, 768, 17);
  const frames = [G, G, G, G].map((f) => ({ ...f, data: new Uint8ClampedArray(f.data) }));
  SR.registerBurst(frames, () => {}, { refIndex: 0 });                              // warm
  const t0 = Date.now();
  SR.registerBurst(frames, () => {}, { refIndex: 0 });
  const withC = Math.max(1, Date.now() - t0);
  const t1 = Date.now();
  SR.registerBurst(frames, () => {}, { refIndex: 0, consensus: false });
  const noC = Math.max(1, Date.now() - t1);
  assert.ok(withC < 3000, `registerBurst took ${withC} ms`);
  assert.ok(withC < noC * 1.4 + 50, `overhead ${((withC / noC - 1) * 100).toFixed(0)}%`);
});

test('consensus band spares noise', () => {
  // same texture, independent sigma≈3 noise per frame: must not be flagged.
  const f = waves(512, 384, 5);
  const noisy = (seed) => {
    const r = rng(seed), d = new Uint8ClampedArray(f.data);
    for (let i = 0; i < d.length; i += 4) { const n = (r() + r() + r() - 1.5) * 2 * 3; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
    return { width: 512, height: 384, data: d };
  };
  const reg = SR.registerBurst([noisy(1), noisy(2), noisy(3), noisy(4)], () => {}, { refIndex: 0 });
  for (const d of reg.details) assert.ok(d.badFraction < 0.02, `noise badFraction ${d.badFraction}`);
});
test('defaultSelection keeps the reference and photos within 0.3 px', () => {
  const d = [{ err: 0.05 }, { err: 2 }, { err: 0.31 }, { err: 9 }];
  assert.deepEqual(SR.defaultSelection(d, 3), [true, false, false, true]);
  // only the reference is good: fall back to photos within 1 px
  assert.deepEqual(SR.defaultSelection([{ err: 0 }, { err: 0.6 }, { err: 3 }], 0), [true, true, false]);
});

test('merge with several modes in one pass matches separate merges', () => {
  const G = waves(240, 180, 13);
  const shifts = [[0, 0], [1.2, -0.4], [-0.6, 0.9], [0.3, 1.5]];
  const frames = shifts.map(([x, y]) => synthFrame(G, x, y));
  const warps = shifts.map(([x, y]) => SR.translation(-x / 2, -y / 2));
  const both = SR.merge(frames, warps, { modes: ['mean', 'median'] });
  assert.deepEqual(both.mean.data, SR.merge(frames, warps, { mode: 'mean' }).data);
  assert.deepEqual(both.median.data, SR.merge(frames, warps, { mode: 'median' }).data);
});

// ---- brightness matching ----

test('registerBurst matches a 5% brighter photo per channel, and the merge uses it', () => {
  const G = waves(1200, 900, 21, 0.8);
  const ref = synthFrame(G, 0, 0), f = synthFrame(G, 1.3, -0.7);
  const bright = { width: f.width, height: f.height, data: f.data.map((v, i) => ((i & 3) === 3 ? v : v * 1.05)) };
  const reg = SR.registerBurst([ref, bright], () => {}, { refIndex: 0 });
  for (const g of reg.details[1].gain) assert.ok(Math.abs(g - 1 / 1.05) < 0.003, `gain ${g}`);
  const off = SR.registerBurst([ref, bright], () => {}, { refIndex: 0, matchBrightness: false });
  const truth = SR.resampleRegion(G, { scale: 1, width: 1200, height: 900 });
  const pOn = SR.psnr(SR.merge([ref, bright], reg.warps), truth, 24), pOff = SR.psnr(SR.merge([ref, bright], off.warps), truth, 24);
  assert.ok(pOn > pOff + 1, `matched ${pOn.toFixed(2)} dB vs not ${pOff.toFixed(2)} dB`);
});

// ---- deblur ----

test('deblur recovers detail from a [1/4 1/2 1/4] blur and leaves flat areas alone', () => {
  const G = waves(240, 180, 9, 1.2);
  const k = [0.25, 0.5, 0.25];
  const blurred = { width: 240, height: 180, data: new Uint8ClampedArray(G.data.length) };
  for (let y = 0; y < 180; y++) for (let x = 0; x < 240; x++) for (let c = 0; c < 4; c++) {
    let v = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) v += k[j + 1] * k[i + 1] * G.data[((Math.min(179, Math.max(0, y + j))) * 240 + Math.min(239, Math.max(0, x + i))) * 4 + c];
    blurred.data[(y * 240 + x) * 4 + c] = c === 3 ? 255 : v;
  }
  const d = SR.deblur(blurred, { amount: 1, noise: 0.5 });
  assert.ok(SR.psnr(d, G, 8) > SR.psnr(blurred, G, 8) + 2, `${SR.psnr(d, G, 8).toFixed(2)} vs ${SR.psnr(blurred, G, 8).toFixed(2)} dB`);
  assert.deepEqual(SR.deblur(blurred, { amount: 0 }).data, blurred.data);
  const flat = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4).fill(120) };
  const r = rng(3); for (let i = 0; i < flat.data.length; i++) flat.data[i] = (i & 3) === 3 ? 255 : 120 + (r() - 0.5) * 4;
  let maxChange = 0; const fd = SR.deblur(flat, { amount: 1 });
  for (let i = 0; i < flat.data.length; i++) maxChange = Math.max(maxChange, Math.abs(fd.data[i] - flat.data[i]));
  assert.ok(maxChange <= 2, `flat noise changed by up to ${maxChange} levels`);
});

test('deblur in strips equals deblur in one piece', () => {
  const G = waves(200, 150, 5, 1.0);
  const a = SR.deblur(G, { amount: 1, noise: 1 }), b = SR.deblur(G, { amount: 1, noise: 1, stripRows: 17 });
  let maxDiff = 0; for (let i = 0; i < a.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a.data[i] - b.data[i]));
  assert.ok(maxDiff <= 1, `maxDiff ${maxDiff}`);
});

test('chooseDeblur picks some deblur for box-sampled aliased bursts, and needs 3 photos', () => {
  const G = waves(1200, 900, 31, 1.6);
  const shots = [[0, 0], [1.1, -0.6], [-0.7, 1.3], [0.4, 0.9]];
  const frames = shots.map(([x, y]) => synthFrame(G, x, y));
  const reg = SR.registerBurst(frames, () => {}, { refIndex: 0 });
  const pick = SR.chooseDeblur(frames, reg.warps, reg.details, 0);
  assert.ok(pick.amount > 0, JSON.stringify(pick.errors));
  assert.equal(SR.chooseDeblur(frames.slice(0, 2), reg.warps, reg.details, 0, { fallback: 0.5 }).amount, 0.5);
});

test('merge of a region equals the same region of the full merge', () => {
  const G = waves(240, 180, 13);
  const frames = [[0, 0], [1.2, -0.4], [-0.6, 0.9]].map(([x, y]) => synthFrame(G, x, y));
  const warps = [SR.IDENTITY, SR.translation(-0.6, 0.2), SR.translation(0.3, -0.45)];
  const full = SR.merge(frames, warps), R = { x: 37, y: 51, width: 60, height: 40 };
  const part = SR.merge(frames, warps, { region: R });
  for (let r = 0; r < R.height; r++) for (let c = 0; c < R.width; c++) for (let ch = 0; ch < 3; ch++) {
    assert.ok(Math.abs(part.data[(r * R.width + c) * 4 + ch] - full.data[((r + R.y) * full.width + c + R.x) * 4 + ch]) <= 1);
  }
});

test('merge rejects unknown modes', () => {
  const f = waves(8, 8);
  assert.throws(() => SR.merge([f], [SR.IDENTITY], { mode: 'ai' }), /Unknown merge mode/);
});

test('psnr/ssim of identical images', () => {
  const f = waves(50, 40);
  assert.equal(SR.psnr(f, f), Infinity);
  assert.ok(Math.abs(SR.ssim(f, f) - 1) < 1e-6);
});

test('registerFrame per photo gives the same result as registerBurst', () => {
  const G = waves(160, 120, 7), frames = [synthFrame(G, 0, 0), synthFrame(G, 1.3, -0.7, 0.4), synthFrame(G, -0.8, 1.1)].map((f) => ({ ...f }));
  const whole = SR.registerBurst(frames);
  const prep = SR.prepareReference(frames[whole.refIndex]);
  const parts = frames.map((f, i) => (i === whole.refIndex ? SR.referenceResult() : SR.registerFrame(prep, f)));
  assert.deepEqual(parts.map((r) => r.warp), whole.warps);
  assert.deepEqual(parts, whole.details);
  assert.equal(SR.pickReference(frames.map(SR.sharpness)), whole.refIndex);
});

test('merge and mergeCFA in bands of whole strips match a single pass (with a local field)', () => {
  const w = 96, h = 160, scale = 2, W = w * scale, H = h * scale;
  const G = waves(w, h, 3);
  const nx = 4, ny = 6, T = 32, field = { x0: 0, y0: 0, T, nx, ny, ok: new Uint8Array(nx * ny).fill(1), dx: new Float32Array(nx * ny), dy: new Float32Array(nx * ny) };
  for (let i = 0; i < nx * ny; i++) { field.dx[i] = 0.6 * Math.sin(i); field.dy[i] = 0.5 * Math.cos(i * 1.7); }
  field.ok[5] = 0;
  const warps = [SR.IDENTITY, { ...SR.translation(-0.3, 0.4), field }, { ...SR.translation(0.6, -0.2), gain: [1.02, 0.98, 1], field }];
  const frames = [G, waves(w, h, 4), waves(w, h, 5)];
  const bands = [[0, 64], [64, 192], [192, H]];                      // multiples of the 32-row strips
  const whole = SR.merge(frames, warps, { modes: ['mean', 'median'] });
  const parts = bands.map(([y, y1]) => SR.merge(frames, warps, { modes: ['mean', 'median'], region: { x: 0, y, width: W, height: y1 - y } }));
  for (const m of ['mean', 'median']) {
    const joined = new Uint8ClampedArray(W * H * 4);
    parts.forEach((p, i) => joined.set(p[m].data, bands[i][0] * W * 4));
    assert.deepEqual(joined, whole[m].data, m);
  }
  const cfa = [0, 1, 1, 2], raw = (s) => { const d = new Float32Array(w * h), r = rng(s); for (let i = 0; i < d.length; i++) d[i] = 200 * r(); return { width: w, height: h, data: d, cfa, black: [0, 0, 0, 0], gain: [1, 1, 1] }; };
  const raws = [raw(1), raw(2), raw(3)], wholeCfa = SR.mergeCFA(raws, warps);
  const joined = new Uint8ClampedArray(W * H * 4);
  for (const [y, y1] of bands) joined.set(SR.mergeCFA(raws, warps, { region: { x: 0, y, width: W, height: y1 - y } }).data, y * W * 4);
  assert.deepEqual(joined, wholeCfa.data);
});

test('preRegister triages shifts without local correction (err/move in full-res px)', () => {
  const B = waves(256, 192, 11);
  const sh = (f, sx, sy) => SR.resampleRegion(f, { scale: 1, warp: SR.translation(-sx, -sy), width: f.width, height: f.height });
  const t0 = Date.now();
  const { refIndex, verdicts, sharpness } = SR.preRegister([B, sh(B, 12, 0), sh(B, 60, -8), sh(B, 0.25, -0.2)], { refIndex: 0 });
  assert.equal(refIndex, 0);
  assert.equal(sharpness.length, 4);
  assert.equal(verdicts[0].verdict, 'good');
  assert.equal(verdicts[0].err, 0);
  // small shift: reported move within ~4 px of the true 12 px full-res shift
  assert.ok(Math.abs(verdicts[1].move - 12) < 4, `move ${verdicts[1].move}`);
  // large shift: must not read as a clean 'good' alignment
  assert.notEqual(verdicts[2].verdict, 'good');
  assert.ok(verdicts[2].move > 50, `large move ${verdicts[2].move}`);
  assert.ok(Date.now() - t0 < 5000, 'preRegister too slow');
  // frames too small for the downscale must throw
  assert.throws(() => SR.preRegister([waves(32, 32, 12)]), /at least/);
  // identical frames exercise the gsum~0 fallback: reference verdict, no throw
  const same = SR.preRegister([B, B, B]);
  assert.equal(same.verdicts[same.refIndex].verdict, 'good');
});

test('preRegister keeps a globally brighter aligned frame good', () => {
  const B = waves(256, 192, 11);
  const sh = (f, sx, sy) => SR.resampleRegion(f, { scale: 1, warp: SR.translation(-sx, -sy), width: f.width, height: f.height });
  const bright = (f, k) => {
    const data = new Uint8ClampedArray(f.data.length);
    for (let i = 0; i < data.length; i += 4) { data[i] = f.data[i] * k; data[i + 1] = f.data[i + 1] * k; data[i + 2] = f.data[i + 2] * k; data[i + 3] = 255; }
    return { ...f, data };
  };
  const { verdicts } = SR.preRegister([B, bright(B, 1.15)]);
  assert.equal(verdicts[1].verdict, 'good');
  assert.ok(verdicts[1].err < 0.3, `err ${verdicts[1].err}`);
  const shifted = SR.preRegister([B, bright(sh(B, 12, 0), 1.15)], { refIndex: 0, downscale: 4 });
  assert.notEqual(shifted.verdicts[1].verdict, 'bad');
  assert.ok(Math.abs(shifted.verdicts[1].move - 12) < 4, `move ${shifted.verdicts[1].move}`);
});

test('preRegister never reports non-finite err or move', () => {
  const flat = (w, h) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(128);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return { width: w, height: h, data };
  };
  const { verdicts } = SR.preRegister([flat(128, 96), flat(128, 96), flat(128, 96)]);
  for (const v of verdicts) {
    assert.ok(v.err === v.err && Number.isFinite(v.err), `err ${v.err}`);
    assert.ok(Number.isFinite(v.move), `move ${v.move}`);
  }
});
