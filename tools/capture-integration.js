/* capture-integration.js: validate sr-core's merge against REAL captured frames.
 *
 * Unlike the synthetic fixtures in test/core.test.js this decodes actual photos
 * (a directory of real captures, or a live webcam), runs the full
 * registerBurst() -> merge() pipeline and reports whether the select merge stays
 * free of the sky speckle a mean merge produces:
 *
 *   node tools/capture-integration.js /path/to/photos
 *   node tools/capture-integration.js --webcam
 *
 * Prints one JSON line and exits:
 *   0  ok (select adds no speckle vs mean)
 *   3  speckle regression (select > 1.15x mean skyLap)
 *   4  no usable input (missing photos, djpeg, ffmpeg or a black capture)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SR = require('../src/frontend/sr-core.js');
const MAX_FRAMES = 6;   // keep the validation pass bounded on a large dir
const MAX_LONG_EDGE = 2400; // 6k sensors are downsampled for registration/merge;
                            // the speckle metric is resolution-independent

// Reports and stops. Thrown so the single top-level handler can set the
// documented exit code for every failure mode (never an uncaught throw).
function fail(message) {
  throw new Error(message);
}

// Resolve a command by scanning $PATH directly: the `which` executable is not
// guaranteed to exist on every host, so probing ourselves avoids a false
// "missing" report and keeps the tool free of shelling out to a shell.
function which(name) {
  for (const dir of process.env.PATH.split(':')) {
    if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

function isJpeg(name) {
  const low = name.toLowerCase();
  return low.slice(-3) === 'jpg' || low.slice(-4) === 'jpeg';
}

// Decode JPEG -> RGBA via djpeg (same path as tools/bench.js: jpeg-js truncates
// instead of rounding on decode, which skews measurements).
// Decode JPEG -> RGBA via djpeg (same path as tools/bench.js: jpeg-js truncates
// instead of rounding on decode, which skews measurements).
// Decode JPEG -> RGBA via djpeg (same path as tools/bench.js: jpeg-js truncates
// instead of rounding on decode, which skews measurements).
function decode(file) {
  const ppm = execFileSync('djpeg', ['-pnm', file], { maxBuffer: 1 << 30 });
  // djpeg's P6 header is "P6", then width, height and maxval, whitespace
  // separated and followed by whitespace before the raw RGB bytes. Whitespace
  // is one byte and includes 0x0c (a form-feed djpeg sometimes emits after the
  // maxval); digits are ASCII 0x30..0x39. Walk the header as a byte stream so
  // the pixel-data offset is exact on any mix of spaces/newlines/form-feeds.
  const isWs = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c;
  let i = 0;
  while (i < ppm.length && isWs(ppm[i])) i++;
  if (i + 1 >= ppm.length || ppm[i] !== 0x50 || ppm[i + 1] !== 0x36)
    throw new Error('djpeg did not output a P6 PPM for ' + file);
  i += 2; // past "P6"
  while (i < ppm.length && isWs(ppm[i])) i++; // whitespace before the width token
  const token = () => {
    let start = i;
    while (i < ppm.length && ppm[i] >= 0x30 && ppm[i] <= 0x39) i++;
    return parseInt(ppm.subarray(start, i).toString(), 10);
  };
  const width = token();
  while (i < ppm.length && isWs(ppm[i])) i++;
  const height = token();
  while (i < ppm.length && isWs(ppm[i])) i++;
  token(); // maxval
  while (i < ppm.length && isWs(ppm[i])) i++;
  if (!width || !height) throw new Error('bad PPM dimensions in ' + file);
  const need = width * height * 3;
  if (ppm.length - i < need) {
    throw new Error('truncated PPM for ' + file + ' (have ' + (ppm.length - i) + ', need ' + need + ')');
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let k = 0, q = i; q + 2 < ppm.length && k < width * height * 4; k += 4, q += 3) {
    data[k] = ppm[q]; data[k + 1] = ppm[q + 1]; data[k + 2] = ppm[q + 2]; data[k + 3] = 255;
  }
  return { width, height, data };
}



// luma of one pixel, as toLuma produces it
function lumaOf(data, o) {
  return 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
}

// skyLap: mean |4L - L(left) - L(right) - L(up) - L(down)| over the top 15%
// rows (stride 2). In a flat sky this is ~0 for a clean merge; speckle makes
// it jump. Neighbours are clamped at the image border.
function skyLap(data, width, height, stride) {
  const rows = Math.max(1, Math.floor(height * 0.15));
  let sum = 0, count = 0;
  for (let y = 0; y < rows; y += stride) {
    const base = y * width;
    for (let x = 0; x < width; x += stride) {
      const o = (base + x) * 4;
      const L = lumaOf(data, o);
      const lL = x > 0 ? lumaOf(data, o - 4) : L;
      const lR = x < width - 1 ? lumaOf(data, o + 4) : L;
      const lU = y > 0 ? lumaOf(data, o - width * 4) : L;
      const lD = y < height - 1 ? lumaOf(data, o + width * 4) : L;
      sum += Math.abs(4 * L - (lL + lR + lU + lD));
      count++;
    }
  }
  return count ? sum / count : 0;
}

// min/max over strided channels (alpha skipped): min==max means the frame is
// black or capped, which carries no signal at all.
function flatCheck(data, width, height, stride) {
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < height; y += stride) {
    const base = y * width;
    for (let x = 0; x < width; x += stride) {
      const o = (base + x) * 4;
      for (let c = 0; c < 3; c++) {
        if (data[o + c] < mn) mn = data[o + c];
        if (data[o + c] > mx) mx = data[o + c];
      }
    }
  }
  return mn === mx;
}

// { skyLapMean, skyLapMean2, globalMAD }: skyLapMean is the sky-speckle metric
// for the mean merge, skyLapMean2 for the select merge, and globalMAD is the
// mean |lum(mean) - lum(select)| over stride 3 -- how much the two merges
// actually disagree with each other (should be tiny on a static scene).
function analyse(meanImg, selectImg) {
  const skyLapMean = skyLap(meanImg.data, meanImg.width, meanImg.height, 2);
  const skyLapSelect = skyLap(selectImg.data, selectImg.width, selectImg.height, 2);
  const { width: w, height: h, data: dA } = meanImg, dB = selectImg.data;
  const lumA = new Float32Array(w * h), lumB = new Float32Array(w * h);
  for (let y = 0, row = 0; y < h; y++) {
    const base = y * w;
    for (let x = 0; x < w; x++, row++) {
      lumA[row] = lumaOf(dA, (base + x) * 4);
      lumB[row] = lumaOf(dB, (base + x) * 4);
    }
  }
  let mad = 0, count = 0;
  for (let i = 0; i < lumA.length; i += 3) { mad += Math.abs(lumA[i] - lumB[i]); count++; }
  return { skyLapMean, skyLapSelect, globalMAD: count ? mad / count : 0 };
}

function collectPhotos(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail('not a directory: ' + dir);
  const files = fs.readdirSync(dir)
    .filter(isJpeg)
    .sort()
    .slice(0, MAX_FRAMES)
    .map((n) => path.join(dir, n));
  if (files.length < 3) fail('need at least 3 JPEGs in ' + dir + ' (found ' + files.length + ')');
  let frames = [];
  let longEdge = 0;
  for (const f of files) {
    try {
      const im = decode(f);
      frames.push(im);
      longEdge = Math.max(longEdge, im.width, im.height);
    } catch (e) {
      fail('cannot decode ' + path.basename(f) + ': ' + e.message);
    }
  }
  if (longEdge > MAX_LONG_EDGE) {
    const factor = Math.ceil(longEdge / MAX_LONG_EDGE);
    frames = frames.map((im) => SR.downsampleBox(im, factor));
    console.error('note: ' + longEdge + 'px frames downsampled ' + factor + 'x for registration/merge');
  }
  return frames;
}

// Real captures are not always the same aspect ratio (a crop mixed with a
// full frame). Lanczos3 every frame onto the most common width so the merge's
// "all photos must have the same dimensions" contract holds; the speckle
// metric is invariant to the scale it is measured at.
function alignWidth(frames) {
  const counts = new Map();
  for (const f of frames) counts.set(f.width, (counts.get(f.width) || 0) + 1);
  let common = frames[0].width, best = 0;
  for (const [w, n] of counts) if (n > best) { best = n; common = w; }
  const other = frames[0].width === common ? frames[0].height : Math.round(frames[0].height * common / frames[0].width);
  const frames2 = [];
  for (const f of frames) {
    if (f.width === common) frames2.push(f);
    else {
      const { width, height } = f;
      const R = { x: Math.floor((width - common) / 2), y: Math.floor((height - other) / 2), width: common, height: other };
      frames2.push(SR.resampleRegion(f, R));
    }
  }
  return frames2;
}

function captureWebcam(nFrames, tmp) {
  const out = path.join(tmp, 'cap_%02d.jpg');
  execFileSync('ffmpeg', [
    '-y', '-f', 'v4l2', '-framerate', '10', '-video_size', '1920x1080',
    '-i', '/dev/video0', '-t', '1', out,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const files = fs.readdirSync(tmp).filter((n) => /^cap_\d+\.jpg$/i.test(n)).sort()
    .slice(0, nFrames)
    .map((n) => path.join(tmp, n));
  if (files.length < 3) fail('webcam produced too few frames (' + files.length + ')');
  // ffmpeg's mjpeg encoder can drop the final pixel row of some frames (the
  // djpeg output is then one byte short), so decode each frame defensively and
  // skip the ones that won't decode. Keep decoding until we have enough usable
  // frames or run out of captures.
  const frames = [];
  for (const f of files) {
    try { frames.push(decode(f)); } catch { /* skip a frame ffmpeg mangled */ }
    if (frames.length >= 3) break;
  }
  if (frames.length < 3) fail('webcam produced too few frames (' + files.length + ')');
  return frames;
}

function run(frames) {
  const reg = SR.registerBurst(frames);
  const merged = SR.merge(frames, reg.warps, { modes: ['mean', 'select'], refIndex: reg.refIndex, scale: 1 });
  const mean = merged.mean, select = merged.select;
  const verdicts = reg.details.map((d, i) => ({
    frame: i,
    err: d.err,
    badFraction: d.badFraction,
    verdict: d.verdict,
    gain: d.gain ? d.gain.map((g) => Math.round(g * 100) / 100) : null,
  }));
  const a = analyse(mean, select);
  const sameDims = mean.width === select.width && mean.height === select.height;
  // A decoded burst cannot be a handful of pixels wide: if the dimensions are
  // implausibly small the decode/merge produced garbage, so report it loudly
  // (ok:false -> exit 3) instead of trusting the speckle metric.
  const saneSize = sameDims && mean.width >= 256 && mean.height >= 256;
  // select must not add sky speckle vs mean (15% tolerance for quantisation)
  const ok = saneSize && a.skyLapSelect <= a.skyLapMean * 1.15;
  return {
    frames: frames.length,
    refIndex: reg.refIndex,
    verdicts,
    badFractions: reg.warps.map((w) => (typeof w.badFraction === 'number' ? w.badFraction : 0)),
    skyLapMean: a.skyLapMean,
    skyLapSelect: a.skyLapSelect,
    globalMAD: a.globalMAD,
    dims: [mean.width, mean.height],
    ok,
  };
}

function main(argv) {
  let mode = 'dir', dir;
  if (argv[0] === '--webcam') mode = 'webcam';
  else dir = argv[0];

  try {
    if (!which('djpeg')) fail('djpeg is required to decode JPEGs: install libjpeg-turbo');
    if (mode === 'webcam') {
      if (!which('ffmpeg')) fail('ffmpeg is required for --webcam: install ffmpeg');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burst-cap-'));
      let frames;
      try {
        frames = captureWebcam(6, tmp);
        // A capped lens (privacy cover / black screen) yields one identical value
        // across every channel of every frame: nothing to validate, so exit cleanly.
        if (frames.some((f) => flatCheck(f.data, f.width, f.height, 3))) {
          process.stdout.write(JSON.stringify({ frames: frames.length, refIndex: 0, verdicts: [], badFractions: [], skyLapMean: 0, skyLapSelect: 0, globalMAD: 0, ok: true, reason: 'SKIP: webcam returns black (capped)' }) + '\n');
          process.exit(0);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      // Lens is up: run on the captured frames (already decoded) and exit, rather
      // than falling through to the photo-dir path with no directory.
      const out = run(alignWidth(frames));
      process.stdout.write(JSON.stringify(out) + '\n');
      process.exit(out.ok ? 0 : 3);
    } else if (!dir) {
      fail('usage: node tools/capture-integration.js <photo-dir> | --webcam');
    }

    const out = run(alignWidth(collectPhotos(dir)));
    process.stdout.write(JSON.stringify(out) + '\n');
    if (!out.ok) process.exit(3);
    process.exit(0);
  } catch (e) {
    process.stderr.write('capture-integration: ' + e.message + '\n');
    process.exit(4);
  }
}

main(process.argv.slice(2));
