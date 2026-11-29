/* global createSRCore, createExif, createBursts, createRaw, tiny */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const SR = createSRCore();
const EXIF = createExif();
const BURSTS = createBursts();
const RAWF = createRaw();
const SCENES = createScenes();

const VERSION = '0.4.0';
const SITE_URL = 'https://docodethatmatters.com/';
const BLOG_URL = 'https://docodethatmatters.com/burst-superres/';
const IMAGE_EXT = /\.(jpe?g|png|arw)$/i;
const RAW_DIRECT_MIN = 6;          // raw bursts this size or larger merge straight from the sensor samples (measured: tools/bench-raw.js)
const MAX_PHOTOS = 8;
const MAX_OUTPUT_PIXELS = 268e6;   // WebKit/Chromium canvas area limit
const CHUNK = 3 * 1024 * 1024;     // bytes per bridge message when saving
const GOOD_PX = 0.3;               // alignment error that counts as "good"
const VERDICT_LABEL = { good: 'Good', soft: 'Soft', bad: 'Too far off' };
const VERDICT_SHORT = { good: 'G', soft: 'S', bad: 'B' };   // chooser triage badges
const MODE_LABEL = { mean: 'Mean', median: 'Median', pairwise: 'Pairwise' };

const state = {
  photos: [],        // { path, name, width, height, thumb, include, detail }
  busy: false,
  aligned: null,     // { key, refIndex } once the worker holds aligned frames for this photo list
  results: null,     // { mode: { canvas, diff } }, plus mainMode, key, inputW, inputH, refIndex
  focus: null,       // centre of the compare crop, output pixels
  beforeReq: 0,
  holdBefore: false,
};

// ---------- worker: all pixel work happens here ----------

// Runs inside the worker; SR is createSRCore() and RAW is createRaw(),
// instantiated there. It keeps the decoded photos and their alignment, so
// ticking photos or changing the method only re-merges.
//
// Decode a raw file, optionally band-parallelized across the helper pool.
// Falls back to a serial decode of the whole file on any band error.
// With a pool of helper workers (MessagePorts the page hands over), alignment
// runs one photo per helper and the merge runs one band of rows per helper;
// without one, everything runs here.
function workerMain(SR, RAW) {
  let frames = null, raws = null, reg = null, orientation = 1, exposure = 1, refOriented = null, finish = null;
  let pool = [], sceneKey = null, curGen = null;
  // Decode a raw file, optionally band-parallelized across the helper pool.
  // Falls back to a serial decode of the whole file on any band error.
  const decodeRaw = async (bytes, info, pool) => {
    const H = info.rawHeight, W = info.rawWidth;
    if (!pool || !pool.length) return RAW.decode(bytes, info);
    const uncompressed = info.compression === 1;
    const bytesPerRow = uncompressed ? W * 2 : W;
    const bands = pool.length * 2;
    const bandH = Math.ceil(H / bands);
    const bandCount = Math.ceil(H / bandH);
    const stripStart = info.stripOffset;
    const tasks = [];
    for (let b = 0; b < bandCount; b++) {
      const r0 = b * bandH, r1 = Math.min(H, r0 + bandH);
      const sub = bytes.slice(stripStart + r0 * bytesPerRow, stripStart + r1 * bytesPerRow);
      const subInfo = { ...info, rawHeight: r1 - r0, stripOffset: 0, stripBytes: (r1 - r0) * (uncompressed ? W * 2 : W) };
      tasks.push({ r0, r1, sub, subInfo });
    }
    const results = new Array(bandCount);
    const chunks = pool.map(async (h) => {
      let b = pool.indexOf(h) % bandCount;
      while (b < bandCount) {
        try {
          const t = tasks[b];
          const reply = await h.call({ type: 'decode', bytes: t.sub, info: t.subInfo, le: bytes[0] === 0x49 }, [t.sub.buffer]);
          results[b] = new Uint16Array(reply.out);
        } catch (err) {
          return undefined;
        }
        b += pool.length;
      }
      return 0;
    });
    await Promise.all(chunks);
    if (results.some((r) => !r)) return RAW.decode(bytes, info);   // fall back to serial
    const raw = new Uint16Array(W * H);
    for (let b = 0; b < bandCount; b++) raw.set(results[b], b * bandH * W);
    return raw;
  };
  const makePool = (ports) => ports.map((port) => {
    const h = { port, pending: new Map(), seq: 0 };
    port.onmessage = (e) => {
      const p = h.pending.get(e.data.id);
      h.pending.delete(e.data.id);
      if (p) (e.data.error ? p.bad(new Error(e.data.error)) : p.ok(e.data));
    };
    h.call = (msg, transfer) => new Promise((ok, bad) => { const id = ++h.seq; h.pending.set(id, { ok, bad }); port.postMessage({ ...msg, id }, transfer || []); });
    return h;
  });
  // Every helper pulls the next task until none are left.
  const runTasks = async (tasks, fn) => {
    let next = 0;
    await Promise.all(pool.map(async (h) => { while (next < tasks.length) await fn(h, tasks[next++]); }));
  };
  const plain = (f) => ({ width: f.width, height: f.height, data: f.data });
  const alignPool = async (frames) => {
    const n = frames.length, report = step('align');
    const sharp = frames.map((f, i) => { report(i / n * 0.1, 'Measuring sharpness'); return SR.sharpness(f); });
    const refIndex = SR.pickReference(sharp);
    await Promise.all(pool.map((h) => h.call({ type: 'ref', frame: plain(frames[refIndex]) })));
    const results = new Array(n);
    results[refIndex] = SR.referenceResult();
    const todo = frames.map((f, i) => i).filter((i) => i !== refIndex);
    let done = 0;
    await runTasks(todo, async (h, i) => {
      results[i] = (await h.call({ type: 'align', frame: plain(frames[i]) })).result;
      report(0.1 + (++done / todo.length) * 0.9, `Aligned ${done} of ${todo.length} photos`);
    });
    report(1, 'Aligned');
    return { refIndex, warps: results.map((r) => r.warp), details: results, sharpness: sharp };
  };
  const step = (phase) => (p, label) => postMessage({ type: 'progress', phase, p, label, gen: curGen });
  const summary = (d, i, w, h) => {
    const W = d.warp, F = W.field, cx = (w - 1) / 2, cy = (h - 1) / 2;
    const [u, v] = SR.mapPoint(W, F, cx, cy);
    let move = 0;
    for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1], [cx, cy]]) {
      const [a, b] = SR.mapPoint(W, F, x, y);
      move = Math.max(move, Math.hypot(a - x, b - y));
    }
    return { dx: u - cx, dy: v - cy, rot: Math.atan2(W.d, W.a) * 180 / Math.PI, move,
      err: d.err, verdict: d.verdict, mode: d.mode, badFraction: d.badFraction, fitRms: d.fitRms || 0, gain: d.gain };
  };
  const oriented = (img) => (orientation === 1 ? img : RAW.orient(img, orientation));
  // Compact mask grid of a warp for the movers overlay, or null without a field.
  const maskGrid = (W) => { const F = W.field; return F ? { x0: F.x0, y0: F.y0, T: F.T, nx: F.nx, ny: F.ny, ok: Array.from(F.ok) } : null; };
  // A shallow-cloned warp that accepts every cell (mover removal off); the
  // stored warps keep their real masks for later merges with removal on.
  const bare = (W) => W.field ? { ...W, field: { ...W.field, ok: new Uint8Array(W.field.ok.length).fill(1) } } : W;
  self.onmessage = async (e) => {
    const msg = e.data;
    if (msg.gen != null) curGen = msg.gen;
    try {
      if (msg.type === 'align') {
        pool = makePool(msg.ports || []); sceneKey = null;
        raws = null; orientation = 1; exposure = 1; finish = null;
        if (msg.frames[0].kind === 'raw') {
          raws = []; frames = [];
          for (let i = 0; i < msg.frames.length; i++) {
            const f = msg.frames[i];
            step('decode')(i / msg.frames.length, `Decoding raw photo ${i + 1} of ${msg.frames.length}`);
            const bytes = new Uint8Array(f.buffer), info = RAW.parse(bytes);
            const raw = await decodeRaw(bytes, info, pool);
            if (i === 0) { exposure = RAW.autoExposure(raw, info, f.targetMean || 110); orientation = info.orientation; finish = RAW.finisher(info, exposure); }
            raws.push({ raw, info, levels: RAW.levels(info) });
            frames.push(RAW.render(raw, info, { exposure, orient: false }));
          }
        } else {
          frames = msg.frames.map((f) => ({ width: f.width, height: f.height, data: new Uint8ClampedArray(f.buffer) }));
        }
        reg = pool.length ? await alignPool(frames) : SR.registerBurst(frames, step('align'));
        refOriented = oriented(frames[reg.refIndex]);
        const { width: w, height: h } = frames[0];
        postMessage({ type: 'aligned', gen: curGen, refIndex: reg.refIndex, raw: !!raws, exposure, masks: reg.warps.map(maskGrid), details: reg.details.map((d, i) => summary(d, i, w, h)) });
      } else if (msg.type === 'merge') {
        const wsrc = msg.keepMask === false ? reg.warps.map(bare) : reg.warps;
        const idx = msg.selection.map((on, i) => (on || i === reg.refIndex ? i : -1)).filter((i) => i >= 0);
        const refK = idx.indexOf(reg.refIndex);
        const direct = !!raws && idx.length >= msg.rawDirectMin;
        const cfa = (k) => ({ width: raws[k].info.width, height: raws[k].info.height, stride: raws[k].info.rawWidth, data: raws[k].raw,
          cfa: raws[k].info.cfa, black: raws[k].levels.black, gain: raws[k].levels.gain });
        // brightness gains were measured on sRGB renders; in linear light they are about g^2.2
        const wl = (k) => ({ ...wsrc[k], gainLinear: (wsrc[k].gain || [1, 1, 1]).map((g) => Math.pow(g, 2.2)) });
        const mergeDirect = (keep, region) => SR.mergeCFA(keep.map(cfa), keep.map(wl), { region, refIndex: keep.indexOf(reg.refIndex), toRGBA: finish, onProgress: region ? undefined : step('merge') });
        const outs = {};
        const rest = msg.modes.filter((m) => !(direct && m === 'mean'));
        if (pool.length) {
          const W = frames[0].width * 2, H = frames[0].height * 2, line = W * 4;
          const dm = direct && msg.modes.includes('mean');   // direct merge of the sensor samples
          const key = idx.join() + (rest.length ? '|f' : '') + (dm ? '|d' : '') + (msg.keepMask === false ? '|keep' : '');
          if (key !== sceneKey) {
            sceneKey = key;
            const scene = { width: frames[0].width, refK, warps: idx.map((i) => wsrc[i]) };
            if (rest.length) scene.frames = idx.map((i) => plain(frames[i]));
            if (dm) {
              scene.warpsL = idx.map(wl);
              scene.raws = idx.map((i) => ({ raw: raws[i].raw, info: raws[i].info, levels: raws[i].levels }));
              scene.finish = { info: raws[0].info, exposure };
            }
            await Promise.all(pool.map((h) => h.call({ type: 'scene', scene })));
          }
          if (dm) outs.mean = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
          for (const m of rest) outs[m] = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
          const rows = Math.max(32, Math.ceil(H / (pool.length * 4) / 32) * 32);   // multiples of the 32-row strips, so bands match a single pass
          const bands = [];
          for (let y = 0; y < H; y += rows) bands.push([y, Math.min(H, y + rows)]);
          let done = 0;
          await runTasks(bands, async (h, [y0, y1]) => {
            const r = await h.call({ type: 'band', y0, y1, rest, direct: dm });
            for (const [m, buf] of Object.entries(r.outs)) outs[m].data.set(new Uint8ClampedArray(buf), y0 * line);
            step('merge')(++done / bands.length, 'Merging');
          });
        } else {
          if (direct && msg.modes.includes('mean')) outs.mean = mergeDirect(idx);
          if (rest.length) Object.assign(outs, SR.merge(idx.map((i) => frames[i]), idx.map((i) => wsrc[i]),
            { modes: rest, refIndex: refK, onProgress: step('merge') }));
        }
        // sharpening after the merge (deblur): fixed amount, or chosen from the burst itself
        let amount = typeof msg.sharpen === 'number' ? msg.sharpen : 0, picked = null;
        if (msg.sharpen === 'auto') {
          step('sharpen')(0, 'Choosing the sharpening');
          const pick = SR.chooseDeblur(idx.map((i) => frames[i]), idx.map((i) => wsrc[i]), idx.map((i) => reg.details[i]), refK,
            direct ? { mergeRegion: (keep, R) => mergeDirect(keep.map((k) => idx[k]), R) } : {});
          amount = pick.amount; picked = pick;
        }
        postMessage({ type: 'progress', phase: 'merge', p: 1, label: 'Comparing with one photo', gen: curGen });
        for (const mode of msg.modes) {
          let out = oriented(outs[mode]);
          if (amount > 0) out = SR.deblur(out, { amount, onProgress: step('sharpen') });
          const diff = SR.compareToSingle(out, refOriented);
          postMessage({ type: 'result', mode, width: out.width, height: out.height, diff, direct: direct && mode === 'mean', buffer: out.data.buffer, gen: curGen }, [out.data.buffer]);
        }
        postMessage({ type: 'merged', count: idx.length, sharpen: amount, auto: msg.sharpen === 'auto', pickNote: picked && picked.reason, gen: curGen });
      } else if (msg.type === 'before' && reg) {
        const r = SR.resampleRegion(refOriented, { scale: msg.scale || 2, x: msg.x, y: msg.y, width: msg.width, height: msg.height });
        postMessage({ type: 'before', id: msg.id, width: r.width, height: r.height, buffer: r.data.buffer, gen: curGen }, [r.data.buffer]);
      }
    } catch (err) {
      postMessage({ type: 'error', message: String((err && err.message) || err), gen: curGen });
    }
  };
}

// A helper worker: one photo's alignment, or one band of rows of the merge,
// at a time. It talks to the main worker over a MessagePort.
function helperMain(SR, RAW) {
  let prep = null, scene = null, finish = null;
  const handle = (msg) => {
    if (msg.type === 'ref') {
      prep = SR.prepareReference(msg.frame);
      return {};
    }
    if (msg.type === 'align') return { result: SR.registerFrame(prep, msg.frame) };
    if (msg.type === 'decode') {
      const bytes = new Uint8Array(msg.bytes);
      const raw = RAW.decode(bytes, msg.info, { le: msg.le });
      return { out: raw.buffer, transfer: [raw.buffer] };
    }
    if (msg.type === 'scene') {
      scene = msg.scene;
      if (scene.raws) finish = RAW.finisher(scene.finish.info, scene.finish.exposure);
      return {};
    }
    // band: output rows [y0, y1) of the merge, as the main worker would make them
    const region = { x: 0, y: msg.y0, width: scene.width * 2, height: msg.y1 - msg.y0 };
    const outs = {}, transfer = [];
    if (msg.direct) {
      const cfa = (r) => ({ width: r.info.width, height: r.info.height, stride: r.info.rawWidth, data: r.raw, cfa: r.info.cfa, black: r.levels.black, gain: r.levels.gain });
      outs.mean = SR.mergeCFA(scene.raws.map(cfa), scene.warpsL, { region, refIndex: scene.refK, toRGBA: finish }).data.buffer;
    }
    if (msg.rest.length) {
      const r = SR.merge(scene.frames, scene.warps, { modes: msg.rest, refIndex: scene.refK, region });
      for (const m of msg.rest) outs[m] = r[m].data.buffer;
    }
    for (const b of Object.values(outs)) transfer.push(b);
    return { outs, transfer };
  };
  self.onmessage = (e) => {
    const port = e.data.port;
    port.onmessage = (ev) => {
      const msg = ev.data;
      try {
        const { transfer, ...reply } = handle(msg);
        port.postMessage({ ...reply, id: msg.id }, transfer || []);
      } catch (err) {
        port.postMessage({ id: msg.id, error: String((err && err.message) || err) });
      }
    };
  };
}

// Built from function source: Chromium (WebView2) refuses file:// workers.
const blobURL = (main) => URL.createObjectURL(new Blob(
  [`const SR = (${createSRCore.toString()})();\nconst RAW = (${createRaw.toString()})();\n(${main.toString()})(SR, RAW);`],
  { type: 'text/javascript' }));
const WORKER_URL = blobURL(workerMain), HELPER_URL = blobURL(helperMain);
let worker = null, onWorker = () => {};
let runGen = 0;

// Helpers hold their own copy of the photos, so the pool is sized to memory.
const HELPER_BYTES = 3e9, MAX_HELPERS = 8, MIN_POOL_PIXELS = 0.5e6;
let helpers = [];
function poolSize(count, w, h, raw) {
  if (window.forceWorkers != null) return window.forceWorkers;   // self-test override
  if (w * h < MIN_POOL_PIXELS) return 0;
  const each = count * w * h * (raw ? 7 : 4) * 1.25;
  const n = Math.min((navigator.hardwareConcurrency || 2) - 1, MAX_HELPERS, Math.floor(HELPER_BYTES / each));
  return n >= 2 ? n : 0;
}
function stopHelpers() { helpers.forEach((x) => x.terminate()); helpers = []; }
// Starts n helpers; returns the ports that go to the main worker.
function startHelpers(n) {
  stopHelpers();
  const ports = [];
  for (let i = 0; i < n; i++) {
    const ch = new MessageChannel(), x = new Worker(HELPER_URL);
    x.onerror = (e) => fail('Worker error: ' + (e.message || e));
    x.postMessage({ port: ch.port1 }, [ch.port1]);
    helpers.push(x); ports.push(ch.port2);
  }
  return ports;
}
function startWorker() {
  stopHelpers();
  if (worker) worker.terminate();
  worker = new Worker(WORKER_URL);
  worker.onmessage = (e) => {
    if (e.data.gen != null && e.data.gen !== runGen) return;   // stale reply from a cancelled run
    try { (e.data.type === 'before' ? showBefore : onWorker)(e.data); } catch (err) { onStage('error ' + err); fail(String((err && err.message) || err)); }
  };
  worker.onerror = (e) => fail('Worker error: ' + (e.message || e));
}
startWorker();

// ---------- photos ----------

let triageSeq = 0;   // increments per folder drop; drops a superseded triage pass
function loadImage(path) {
  const img = new Image();
  img.src = tiny.fileURL(path);
  return img.decode().then(() => img);
}

const fileName = (p) => p.split(/[\\/]/).pop();
const photoKey = () => state.photos.map((p) => p.path).join('\n');

const b64bytes = (b64) => (Uint8Array.fromBase64 ? Uint8Array.fromBase64(b64) : fromBase64(b64));

// Thumbnail data URL and mean luma (0..255) of an image element.
function thumbOf(img) {
  const c = document.createElement('canvas');
  c.width = 100; c.height = Math.max(1, Math.round(100 * img.naturalHeight / img.naturalWidth));
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return { thumb: c.toDataURL('image/jpeg', 0.8), mean: s / (d.length / 4) };
}

// Camera and exposure from a photo's own metadata, for the line under the
// compare view. Best effort: a broken header just means no line.
async function jpegCameraInfo(path) {
  try { return EXIF.cameraInfo(EXIF.extractApp1(b64bytes(await tiny.api.call('readHead', { path })))); }
  catch { return null; }
}

// An ARW: size and metadata from the header, thumbnail from the embedded preview.
async function rawEntry(path) {
  const head = b64bytes(await tiny.api.call('readHead', { path, bytes: 200000 }));
  const info = RAWF.parse(head), meta = RAWF.headerInfo(head);
  const turned = info.orientation === 6 || info.orientation === 8;
  const entry = { path, name: fileName(path), raw: true, meta, cam: meta, width: turned ? info.height : info.width, height: turned ? info.width : info.height };
  if (meta.preview) {
    const jpg = b64bytes(await tiny.api.call('readRange', { path, offset: meta.preview.offset, length: meta.preview.length }));
    const url = URL.createObjectURL(new Blob([jpg], { type: 'image/jpeg' }));
    try {
      const img = new Image(); img.src = url; await img.decode();
      Object.assign(entry, thumbOf(img));
    } finally { URL.revokeObjectURL(url); }
  }
  return entry;
}

async function addPaths(paths) {
  const fresh = paths.filter((p) => IMAGE_EXT.test(p) && !state.photos.some((x) => x.path === p));
  if (paths.length && !fresh.length) setStatus('Those photos are already in the list, or are not JPEG, PNG or Sony ARW.', true);
  let skipped = 0;
  for (const path of fresh) {
    if (state.photos.length >= MAX_PHOTOS) { skipped++; continue; }
    try {
      if (RAWF.isRawName(path)) {
        state.photos.push({ ...(await rawEntry(path)), include: true, detail: null });
      } else {
        const img = await loadImage(path);
        state.photos.push({ path, name: fileName(path), width: img.naturalWidth, height: img.naturalHeight,
          ...thumbOf(img), include: true, detail: null,
          cam: /\.jpe?g$/i.test(path) ? await jpegCameraInfo(path) : null });
        img.src = '';
      }
    } catch (e) {
      setStatus(`Could not read ${fileName(path)}: ${(e && e.message) || e}`, true);
    }
  }
  if (state.photos.length) applySharpenDefault();
  if (skipped) setStatus(`Up to ${MAX_PHOTOS} photos. ${skipped} more were not added.`);
  photosChanged();
  if (state.photos.length >= 2) showGuideHintOnce();
}

// Dropped or picked files and folders: expand folders, and when they hold
// several bursts, let the user pick one.
async function addDropped(paths) {
  const files = await tiny.api.call('listImages', { paths });
  if (!files.length) return setStatus('No JPEG, PNG or Sony ARW photos there.', true);
  if (files.length <= MAX_PHOTOS && !paths.some((p) => !IMAGE_EXT.test(p))) return addPaths(files);
  setStatus(`Reading ${files.length} photos to find the bursts…`);
  const withTimes = [];
  for (const path of files) {
    let time = null;
    if (files.length <= 400) {
      try {
        if (/\.jpe?g$/i.test(path)) time = EXIF.captureTime(EXIF.extractApp1(b64bytes(await tiny.api.call('readHead', { path }))));
        else if (RAWF.isRawName(path)) time = RAWF.headerInfo(b64bytes(await tiny.api.call('readHead', { path, bytes: 4096 }))).time;
      } catch { /* no EXIF */ }
    }
    withTimes.push({ path, time });
  }
  const groups = BURSTS.groupBursts(withTimes).filter((g) => g.paths.length >= 2);
  setStatus('');
  if (!groups.length) return addPaths(files.slice(0, MAX_PHOTOS));
  if (groups.length === 1) return addBurst(groups[0]);
  showBurstChooser(groups);
  const seq = ++triageSeq;   // a later drop supersedes the chooser; only the latest triage wins
  triageGroups(groups, () => seq === triageSeq && !$('bursts').hidden).then((t) => showBurstChooser(groups, t));
}

function addBurst(g, tri) {
  $('bursts').hidden = true;
  state.photos = [];
  const addedPaths = g.paths.slice(0, MAX_PHOTOS);
  return (state.adding = addPaths(addedPaths).then(() => {
    if (tri) {
      const keptSet = new Set(tri.kept.map((k) => BURSTS.sampleTriageIdx(g.paths.length, tri.verdicts.length)[k - 1]));   // full paths kept
      // the reference is the first photo, and the pipeline needs at least three
      const keep = BURSTS.applyTriageKeep(g.paths, addedPaths, keptSet, 3);
      state.photos = state.photos.map((p, i) => ({ ...p, include: keep[i] }));
      // never claim that kept frames all line up when some were forced in to
      // reach the pipeline's minimum of three
      const kept = state.photos.filter((p) => p.include).length;
      // keptSet holds full paths, so every included photo must be in it
      const allLineUp = state.photos.every((p) => !p.include || keptSet.has(p.path));
      setStatus(`${g.paths.length > MAX_PHOTOS ? `${g.name} has ${g.paths.length} photos; the first ${MAX_PHOTOS} were added.` : ''}Using the ${kept} best-aligned frames.` + (allLineUp ? '; unticked ones are badged Too far off.' : ''));
      renderList(); updateStale();
    } else if (g.paths.length > MAX_PHOTOS) {
      setStatus(`${g.name} has ${g.paths.length} photos; the first ${MAX_PHOTOS} were added.`);
    }
  }));
}

// One frame for triage, decoded the way addPaths reads a photo: JPEG/PNG
// through the browser, RAW through its embedded preview. RGBA at that size;
// preRegister downscales internally.
async function triageFrame(path) {
  let url = null, img;
  if (RAWF.isRawName(path)) {
    const meta = RAWF.headerInfo(b64bytes(await tiny.api.call('readHead', { path, bytes: 200000 })));
    if (!meta.preview) throw new Error('no preview');
    const jpg = b64bytes(await tiny.api.call('readRange', { path, offset: meta.preview.offset, length: meta.preview.length }));
    url = URL.createObjectURL(new Blob([jpg], { type: 'image/jpeg' }));
    img = new Image(); img.src = url;
    try { await img.decode(); } finally { img.src = ''; if (url) URL.revokeObjectURL(url); }
  } else {
    img = await loadImage(path);
  }
  try {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    return { width: c.width, height: c.height, data: g.getImageData(0, 0, c.width, c.height).data };
  } finally { img.src = ''; if (url) URL.revokeObjectURL(url); }
}

const TRIAGE_GROUPS = 12, TRIAGE_SAMPLES = 6, TRIAGE_MAX_FRAMES = 60, TRIAGE_MS = 20000;
// Ranks the bursts cheaply before the user picks one. Returns an array
// parallel to groups: null = not triaged (skipped, too slow, or a decode
// error), else { verdicts, kept, usable, meanErr }. Frames decode one at a
// time per burst; the whole pass stops at 60 decoded frames or 20 s.
async function triageGroups(groups, live) {
  const t0 = Date.now();
  const out = new Array(groups.length).fill(null);
  let decoded = 0;
  for (let i = 0; i < Math.min(groups.length, TRIAGE_GROUPS); i++) {
    if (decoded >= TRIAGE_MAX_FRAMES || Date.now() - t0 >= TRIAGE_MS) break;
    if (!live()) break;   // a newer folder drop has superseded this pass
    const n = Math.min(groups[i].paths.length, TRIAGE_SAMPLES);
    const idx = BURSTS.sampleTriageIdx(groups[i].paths.length, n);
    try {
      const frames = [];
      for (const k of idx) { frames.push(await triageFrame(groups[i].paths[k])); decoded++; }
      const r = SR.preRegister(frames);
      const kept = r.verdicts.map((v, k) => v.verdict !== 'bad' ? k + 1 : 0).filter(Boolean);
      out[i] = { verdicts: r.verdicts, kept, usable: kept.length,
        meanErr: r.verdicts.reduce((s, v) => s + v.err, 0) / r.verdicts.length };
    } catch { out[i] = null; }
  }
  return out;
}

// With triage results the rows sort best-first (usable frames desc, then mean
// alignment error asc; untriaged last) and gain per-frame verdict badges plus
// a recommendation. Without them the chooser looks exactly as before.
function showBurstChooser(groups, triage) {
  $('burstsTitle').textContent = `Found ${groups.length} bursts. Pick one:`;
  const order = BURSTS.rankTriaged(groups.map((_, i) => i), triage);
  $('burstList').innerHTML = order.map((i) => {
    const t = triage && triage[i];
    const rec = t ? ` <span class="muted">· ${t.usable >= 3 ? `merge ${t.usable}: frames ${t.kept.join(', ')}` : 'not enough aligned frames'}</span>` : '';
    const badges = t ? ' ' + t.verdicts.map((v) => `<span class="badge ${v.verdict}" title="${esc(VERDICT_LABEL[v.verdict])} · ${v.err.toFixed(2)} px">${VERDICT_SHORT[v.verdict]}</span>`).join(' ') : '';
    return `<li><button data-g="${i}">${esc(groups[i].name)} <span class="muted">· ${groups[i].paths.length} photos</span>${rec}${badges}</button></li>`;
  }).join('');
  $('burstList').onclick = (e) => { const b = e.target.closest('button[data-g]'); if (b) addBurst(groups[+b.dataset.g], triage && triage[+b.dataset.g]); };
  $('bursts').hidden = false;
}

function fromBase64(b64) {
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const GUIDE_HINT_KEY = 'burstsr.guideHintDismissed';
function guideHintDismissed() {
  if (typeof localStorage === 'undefined') return true;
  try { return !!localStorage.getItem(GUIDE_HINT_KEY); } catch { return true; }
}
function dismissGuideHint() {
  const h = document.getElementById('guideHint');
  if (h) h.remove();
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem(GUIDE_HINT_KEY, '1'); } catch { /* not persisted */ }
}
function showGuideHintOnce() {
  if (guideHintDismissed()) return;
  const chips = document.getElementById('sceneSel');
  if (!chips || document.getElementById('guideHint')) return;
  const p = document.createElement('p');
  p.className = 'advice';
  p.id = 'guideHint';
  p.textContent = "New here? Tap what you're shooting — each guide has tips that make the merge better. ";
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('aria-label', 'Dismiss this tip');
  b.textContent = 'Got it';
  b.addEventListener('click', dismissGuideHint);
  p.appendChild(b);
  chips.insertAdjacentElement('afterend', p);
  if (typeof localStorage !== 'undefined') { try { localStorage.setItem(GUIDE_HINT_KEY, '1'); } catch { /* not persisted */ } }
}

function photosChanged() {
  if (state.aligned && state.aligned.key !== photoKey()) state.aligned = null;
  renderList();
  updateStale();
  updateEstimate();
  updateHints();
}

function badgeFor(p, i) {
  const d = p.detail;
  if (!d) return '';
  if (state.aligned && i === state.aligned.refIndex) return '<span class="badge ref" title="The sharpest photo. The others are aligned to it.">Reference</span>';
  const tip = `moved ${d.dx.toFixed(2)}, ${d.dy.toFixed(2)} px` +
    (Math.abs(d.rot) >= 0.005 ? ` · turned ${d.rot.toFixed(2)}°` : '') +
    ` · alignment error ${d.err.toFixed(2)} px` +
    (d.mode === 'local' ? ` · handheld correction on${d.badFraction > 0.005 ? `, ${(d.badFraction * 100).toFixed(0)}% of the picture left out where it did not match` : ''}` : '');
  return `<span class="badge ${d.verdict}" data-badge title="${esc(tip)}">${VERDICT_LABEL[d.verdict]}</span>`;
}

function renderList() {
  $('list').innerHTML = state.photos.map((p, i) => {
    const isRef = state.aligned && i === state.aligned.refIndex;
    return `<li class="${p.include || isRef ? '' : 'off'}">
      <input type="checkbox" data-inc="${i}" ${p.include || isRef ? 'checked' : ''} ${isRef || state.busy ? 'disabled' : ''}
        title="${isRef ? 'The reference is always used' : 'Use this photo in the merge'}" aria-label="Use ${esc(p.name)}">
      <img src="${p.thumb}" alt="">
      <div><div class="name" title="${esc(p.path)}">${esc(p.name)}</div>
        <div class="meta${isRef ? ' ref' : ''}">${p.width} × ${p.height}${p.raw ? ' · RAW' : ''}</div></div>
      ${badgeFor(p, i)}
      <button class="remove" data-rm="${i}" title="Remove" aria-label="Remove ${esc(p.name)}" ${state.busy ? 'disabled' : ''}>×</button>
    </li>`;
  }).join('');
  const using = state.photos.filter((p, i) => p.include || (state.aligned && i === state.aligned.refIndex)).length;
  const offBadly = state.photos.filter((p) => !p.include && p.detail && p.detail.err > GOOD_PX).length;
  $('using').textContent = state.aligned && state.photos.length
    ? `Merging ${using} of ${state.photos.length} photos.` +
      (offBadly ? ` ${offBadly} did not line up well enough; tick ${offBadly > 1 ? 'them' : 'it'} to use ${offBadly > 1 ? 'them' : 'it'} anyway.` : '')
    : '';
  $('merge').disabled = state.busy || state.photos.length < 2;
  $('merge').textContent = state.results ? 'Merge again' : 'Merge';
  for (const id of ['pick', 'pickFolder', 'mode', 'compareMethods', 'sharpen']) $(id).disabled = state.busy;
}

let badgeTip = 0;   // clears a tapped badge's text a few seconds later
$('list').addEventListener('click', (e) => {
  if (state.busy) return;
  const rm = e.target.closest('[data-rm]');
  if (rm) { state.photos.splice(+rm.dataset.rm, 1); state.aligned = null; photosChanged(); return; }
  const badge = e.target.closest('[data-badge]');
  if (badge && window.matchMedia('(pointer: coarse)').matches) {
    setStatus(badge.title);
    clearTimeout(badgeTip); badgeTip = setTimeout(() => { if ($('status').textContent === badge.title) setStatus(''); }, 4000);
    return;
  }
  const inc = e.target.closest('[data-inc]');
  if (inc) { state.photos[+inc.dataset.inc].include = inc.checked; renderList(); updateStale(); }
});

async function pickPhotos() {
  if (state.busy) return;
  const paths = await tiny.dialog.openFiles({ types: ['jpg', 'jpeg', 'JPG', 'JPEG', 'png', 'PNG', 'arw', 'ARW'] });
  if (paths) await addDropped(paths);
}
async function pickFolder() {
  if (state.busy) return;
  const dir = await tiny.dialog.pickFolder();
  if (dir) await addDropped([dir]);
}

// ---------- status, progress, estimate ----------

function setStatus(text, isError = false) {
  $('status').textContent = text;
  $('status').classList.toggle('err', isError);
}
function setProgress(p) {
  $('progress').hidden = p == null;
  $('progress').firstElementChild.style.width = `${Math.round((p || 0) * 100)}%`;
  $('progress').setAttribute('aria-valuenow', String(Math.round((p || 0) * 100)));
}
function setBusy(b) {
  state.busy = b;
  document.body.classList.toggle('busy', b);
  $('cancel').hidden = !b;
  $('saveJpg').disabled = $('savePng').disabled = $('remerge').disabled = b;
  renderList();
}
function fail(message) {
  setBusy(false); setProgress(null); setStatus(message, true);
  window.dispatchEvent(new CustomEvent('merge-end', { detail: { ok: false, message } }));
}

// Seconds per photo-megapixel for align + merge, from the last run on this
// computer (falls back to a figure measured on a 2024 laptop).
const stored = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* not persisted */ } },
};
function rate() { return +(stored.get('secPerPhotoMP') || 0.35); }
function updateEstimate() {
  const n = state.photos.length;
  if (n < 2 || state.busy) { $('estimate').textContent = ''; return; }
  const mp = state.photos[0].width * state.photos[0].height / 1e6, s = n * mp * rate();
  $('estimate').textContent = `About ${s < 90 ? Math.round(s) + ' s' : Math.round(s / 60) + ' min'} for ${n} photos of ${mp.toFixed(0)} MP` +
    (stored.get('secPerPhotoMP') ? ', based on your last merge.' : ' (rough; handheld bursts take longer).');
}

function etaText(phase) {
  if (!phase.p || phase.p < 0.05) return '';
  const left = (performance.now() - phase.t0) / 1000 * (1 - phase.p) / phase.p;
  return left < 2 ? '' : ` About ${left < 90 ? Math.round(left) + ' s' : Math.round(left / 60) + ' min'} left.`;
}

// ---------- align + merge ----------

let onStage = () => {};   // self-test progress hook (see the end of this file)
async function decodeAll() {
  const frames = [], c = document.createElement('canvas');
  const g = c.getContext('2d', { willReadFrequently: true });
  for (let i = 0; i < state.photos.length; i++) {
    setStatus(`Reading photo ${i + 1} of ${state.photos.length}…`);
    if (state.photos[i].raw) {
      frames.push({ kind: 'raw', buffer: await readBytes(state.photos[i].path), targetMean: state.photos[0].mean });
      await onStage('read ' + i);
      continue;
    }
    const img = await loadImage(state.photos[i].path);
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    g.drawImage(img, 0, 0);
    frames.push({ kind: 'rgba', width: c.width, height: c.height, buffer: g.getImageData(0, 0, c.width, c.height).data.buffer });
    img.src = '';
    await onStage('decoded ' + i);
  }
  c.width = c.height = 0;
  return frames;
}

// Whole file as an ArrayBuffer. XHR, because fetch() of file:// URLs reports
// status 0 / not ok in WebKitGTK even when it returns the bytes.
function readBytes(path) {
  return new Promise((ok, bad) => {
    const x = new XMLHttpRequest();
    x.open('GET', tiny.fileURL(path));
    x.responseType = 'arraybuffer';
    x.onload = () => (x.response && x.response.byteLength ? ok(x.response) : bad(new Error('empty read')));
    x.onerror = () => bad(new Error('could not read ' + fileName(path)));
    x.send();
  });
}

// Sharpening after the merge: RAW photos default to Auto (measured to help or
// stay neutral), camera JPEGs to Off (they are sharpened in camera; Auto and
// strong settings measured worse on simulated sharpened JPEGs).
let sharpenTouched = false;
let modeTouched = false;
function applySharpenDefault() {
  if (sharpenTouched || !state.photos.length) return;
  $('sharpen').value = state.photos.every((p) => p.raw) ? 'auto' : 'off';
  updateHints();
}
const sharpenWanted = () => { const v = $('sharpen').value; return v === 'off' ? 0 : v === 'auto' ? 'auto' : +v; };

const modesWanted = () => {
  const main = $('mode').value;
  return $('compareMethods').checked ? [main, main === 'median' ? 'mean' : 'median'] : [main];
};
const mergeKey = () => photoKey() + '|' + state.photos.map((p) => +p.include).join('') + '|' + modesWanted().join(',') + '|' + $('sharpen').value + '|' + (+$('noMovers').checked);

// One plain sentence for each setting, so nobody has to guess what a control
// does before trying it.
const MODE_HINT = {
  mean: 'Averages the photos: least noise, the usual best choice. Pick Median if something moved between shots.',
  median: 'Resists things that moved between shots (people, leaves), a little noisier.',
  pairwise: 'Blend of the two best-aligned photos, the method from the guide.',
};
const SHARPEN_HINT = {
  off: 'Helps RAW files recover fine edges. Camera JPEGs are already sharpened, so it can make them worse — leave Off unless RAW.',
  auto: 'Tests a photo left out of the merge and picks a safe amount.',
  0.25: 'A light pass over flat areas and edges.',
  0.5: 'A visible pass on fine detail. Watch for grainy edges.',
  1: 'A strong pass. Can add halos around hard edges.',
};
const SHARPEN_NAME = { 0.25: 'Gentle', 0.5: 'Medium', 1: 'Strong' };
function updateHints() {
  $('modeHint').textContent = MODE_HINT[$('mode').value] || '';
  $('sharpenHint').textContent = SHARPEN_HINT[$('sharpen').value] || '';
}

function summaryText(details, refIndex) {
  let move = 0, worst = 0;
  details.forEach((d, i) => { if (i !== refIndex) { move = Math.max(move, d.move); worst = Math.max(worst, d.err); } });
  const local = details.some((d) => d.mode === 'local');
  return `Camera moved up to ${move.toFixed(1)} px between shots` + (local ? ' (handheld correction used)' : '') +
    `. Worst alignment error: ${worst.toFixed(2)} px.`;
}

function methodAdvice(details, refIndex, sel) {
  const used = details.map((d, i) => i).filter((i) => sel[i]);
  const masked = used.filter((i) => i !== refIndex && details[i].badFraction > 0.02).length;
  const softUsed = used.filter((i) => i !== refIndex && details[i].err > GOOD_PX).length;
  if (masked >= 1 || softUsed >= 2) {
    return 'Something moved between shots. Median will drop the moving parts cleanly — switch the method to Median.';
  }
  if (used.length >= 4) {
    return 'These line up well — Mean is your best choice.';
  }
  return null;
}

function warningsFor(details, refIndex, sel) {
  const out = [];
  const why = 'Something moved, or the camera moved enough that near and far things shifted differently (parallax). ' +
    `Photos with an alignment error above ${GOOD_PX} px soften or ghost the result.`;
  const off = details.filter((d, i) => i !== refIndex && !sel[i]).length;
  const softUsed = details.filter((d, i) => i !== refIndex && sel[i] && d.err > GOOD_PX).length;
  if (off) out.push([`${off} photo${off > 1 ? 's' : ''} did not line up well enough and ${off > 1 ? 'are' : 'is'} unticked.`,
    why + ' Tick them to use them anyway, or try Median.']);
  if (softUsed) out.push([`${softUsed} soft photo${softUsed > 1 ? 's are' : ' is'} used, because no photo lined up better. Expect some softness.`,
    why + ` Untick ${softUsed > 1 ? 'them' : 'it'} to get just the sharpest photo upscaled, or reshoot with the camera braced.`]);
  const masked = details.filter((d) => d.badFraction > 0.02).length;
  if (masked) out.push([masked > 1 ? `Parts of ${masked} photos were left out where they did not match.` : 'Part of 1 photo was left out where it did not match.',
    'Those areas (for example leaves in the wind, people, or the edge of a near object) come from the other photos only.']);
  if (details.every((d, i) => i === refIndex || d.move < 0.1)) out.push(['The photos did not move at all between shots.',
    'Merging still cuts noise, but a tiny shift between shots is what adds detail.']);
  return out;
}

async function runMerge() {
  if (state.busy || state.photos.length < 2) return;
  const { width: w, height: h } = state.photos[0];
  if (state.photos.some((p) => p.width !== w || p.height !== h)) return fail('All photos must be the same size.');
  if (state.photos.some((p) => !!p.raw !== !!state.photos[0].raw)) return fail('Use either RAW files or JPEG/PNG files in one merge, not both.');
  if (4 * w * h > MAX_OUTPUT_PIXELS) return fail(`Photos up to ${Math.floor(MAX_OUTPUT_PIXELS / 4e6)} MP are supported (the 2× result must fit in one canvas).`);

  setBusy(true);
  runGen++;   // one generation per run; stale worker replies are dropped
  $('estimate').textContent = '';
  setProgress(0);
  const started = performance.now();
  const phase = { t0: started, p: 0 };
  const needAlign = !state.aligned;

  onWorker = (msg) => {
    if (msg.type === 'progress') {
      const span = { decode: [0, 0.15], align: [0.15, 0.45], merge: [0.45, 0.85], sharpen: [0.85, 1] }[msg.phase] || [0, 1];
      const lo = needAlign ? span[0] : Math.max(0, (span[0] - 0.45) / 0.55), hi = needAlign ? span[1] : Math.max(0, (span[1] - 0.45) / 0.55);
      const p = lo + msg.p * (hi - lo);
      if (msg.phase !== phase.name) { phase.name = msg.phase; phase.t0 = performance.now(); }
      phase.p = msg.p;
      setProgress(p);
      setStatus(msg.label + '…' + etaText(phase));
      onStage(msg.label + ' ' + msg.p.toFixed(2));
    } else if (msg.type === 'aligned') {
      state.aligned = { key: photoKey(), refIndex: msg.refIndex, raw: msg.raw, exposure: msg.exposure, masks: msg.masks };
      const sel = SR.defaultSelection(msg.details, msg.refIndex, GOOD_PX);
      msg.details.forEach((d, i) => { state.photos[i].detail = d; state.photos[i].include = sel[i]; });
      $('summary').textContent = summaryText(msg.details, msg.refIndex);
      const advice = methodAdvice(msg.details, msg.refIndex, sel);
      const adviceHtml = advice ? `<p class="advice">${esc(advice)}</p>` : '';
      $('warnings').innerHTML = adviceHtml + warningsFor(msg.details, msg.refIndex, sel)
        .map(([t, more]) => `<details><summary>${esc(t)}</summary><p>${esc(more)}</p></details>`).join('');
      renderList();
      if (sel.filter(Boolean).length < 2) {
        return fail('No other photo lined up closely enough with the sharpest one. Tick photos to merge them anyway, or reshoot with the camera braced.');
      }
      requestMerge();
    } else if (msg.type === 'result') {
      pending[msg.mode] = msg;
    } else if (msg.type === 'merged') {
      state.mergeInfo = { sharpen: msg.sharpen, auto: msg.auto, direct: Object.values(pending).some((m) => m.direct) };
      showResults(pending, w, h, msg.count);
      setBusy(false); setProgress(null);
      const secs = (performance.now() - started) / 1000;
      if (needAlign) stored.set('secPerPhotoMP', String(secs / (state.photos.length * w * h / 1e6)));
      setStatus(`Merged ${msg.count} photos in ${secs.toFixed(1)} s.`);
      $('expect').open = false;
      window.dispatchEvent(new CustomEvent('merge-end', { detail: { ok: true } }));
    } else if (msg.type === 'error') fail(msg.message);
  };

  let pending = {};
  const requestMerge = () => {
    pending = {};
    worker.postMessage({ type: 'merge', gen: runGen, selection: state.photos.map((p) => p.include), modes: modesWanted(), sharpen: sharpenWanted(), rawDirectMin: RAW_DIRECT_MIN, keepMask: $('noMovers').checked });
  };

  if (!needAlign) return requestMerge();
  $('warnings').innerHTML = $('summary').textContent = '';
  state.photos.forEach((p) => { p.detail = null; p.include = true; });
  let frames;
  try { frames = await decodeAll(); } catch (e) { return fail('Could not read the photos: ' + e); }
  const ports = startHelpers(poolSize(frames.length, w, h, !!state.photos[0].raw));
  worker.postMessage({ type: 'align', gen: runGen, frames, ports }, [...frames.map((f) => f.buffer), ...ports]);
}

function cancelMerge() {
  if (!state.busy) return;
  startWorker();               // the only way to stop a busy worker; it loses the frames
  state.aligned = null;
  fail('Cancelled.');
  renderList(); updateStale(); updateEstimate();
}

// ---------- result + before/after ----------

function showResults(msgs, inputW, inputH, count) {
  const results = {};
  for (const [mode, m] of Object.entries(msgs)) {
    const canvas = document.createElement('canvas');
    canvas.width = m.width; canvas.height = m.height;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.buffer), m.width, m.height), 0, 0);
    results[mode] = { canvas, diff: m.diff, width: m.width, height: m.height };
  }
  const mainMode = modesWanted()[0], main = results[mainMode];
  state.results = { ...results, mainMode, modes: Object.keys(results), key: mergeKey(), width: main.width, height: main.height,
    refIndex: state.aligned.refIndex, count };
  if (!state.focus || state.focus.x >= main.width || state.focus.y >= main.height) state.focus = { x: main.width / 2, y: main.height / 2 };

  const ov = $('overview'), s = Math.min(440 / main.width, 300 / main.height);
  ov.width = Math.round(main.width * s); ov.height = Math.round(main.height * s);
  const mi = state.mergeInfo || {};
  const how = [state.aligned.raw ? (mi.direct && mainMode === 'mean' ? 'RAW, merged from the sensor samples' : 'RAW, demosaiced then merged') : null,
    mi.sharpen > 0 ? `sharpened ${SHARPEN_NAME[mi.sharpen] || mi.sharpen}${mi.auto ? ' (auto)' : ''}` : mi.auto ? 'no sharpening needed (auto)' : null].filter(Boolean).join(' · ');
  $('dims').textContent = `${main.width} × ${main.height} px, from ${count} photos of ${inputW} × ${inputH}` + (how ? ` · ${how}` : '');
  $('diff').textContent = `${MODE_LABEL[mainMode]} vs one photo upscaled 2×: mostly a drop in noise — ` +
    `on average a pixel differs by ${main.diff.meanAbs.toFixed(1)} of 255 levels, and ` +
    `${main.diff.pctOver.toFixed(0)}% of pixels differ by more than ${main.diff.threshold} levels.`;
  renderOsd();
  $('compareWrap').hidden = state.results.modes.length < 2;
  const other = state.results.modes[1];
  if (other) $('compareSel').options[1].textContent = `${MODE_LABEL[mainMode]} vs ${MODE_LABEL[other]}`;
  $('empty').hidden = true;
  $('view').hidden = false;
  for (const [btn, els] of [['btnHistogram', ['histPanel']], ['btnNR', ['nrCanvas', 'nrLegend']], ['btnMovers', ['moverCanvas', 'moverLegend']]]) {
    els.forEach((id) => { $(id).hidden = true; });
    $(btn).setAttribute('aria-pressed', 'false');
  }
  $('nrCanvas').style.clipPath = 'none';
  $('moverCanvas').style.clipPath = 'none';
  renderList(); updateStale();
  renderCompare();
}

// EVF-style OSD strip on the canvas: exposure from the reference photo's
// EXIF, output size, worst alignment delta. Hidden when nothing is known
// (for example PNG inputs with no EXIF and no alignment yet).
function renderOsd() {
  const ref = state.results && state.photos[state.results.refIndex];
  const c = ref && ref.cam;
  const el = $('osd');
  const expo = (t) => {
    if (!t || !t[0] || !t[1]) return null;
    const v = t[0] / t[1];
    return v >= 1 ? (v >= 10 ? String(Math.round(v)) : String(+v.toFixed(1))) : `1/${Math.round(1 / v)}`;
  };
  const parts = [
    c && c.focalLength && c.focalLength[1] ? `${Math.round(c.focalLength[0] / c.focalLength[1])} mm` : null,
    c && c.fNumber && c.fNumber[1] ? `f/${+(c.fNumber[0] / c.fNumber[1]).toFixed(1)}` : null,
    c && expo(c.exposureTime),
    c && c.iso ? `ISO ${c.iso}` : null,
    state.results ? `${state.results.width}×${state.results.height}` : null,
    state.photos.some((p) => p.detail) ? (() => {
      let worst = 0;
      state.photos.forEach((p) => { if (p.detail && p.detail.err > worst) worst = p.detail.err; });
      return worst ? `Δ ${worst.toFixed(2)}px` : null;
    })() : null,
  ].filter(Boolean);
  if (!parts.length) { el.hidden = true; return; }
  el.textContent = parts.join('  ·  ');
  el.hidden = false;
}

// Luma histogram of the merged canvas, drawn onto #histPanel from a small
// downsampled copy (never full-resolution pixels into JS).
function renderHistogram() {
  const src = $('after');
  if (!src.width) return;
  const s = Math.min(480 / src.width, 360 / src.height, 1);
  const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
  const off = document.createElement('canvas');
  off.width = w; off.height = h;
  const og = off.getContext('2d');
  og.drawImage(src, 0, 0, w, h);
  const d = og.getImageData(0, 0, w, h).data;
  const bins = new Float64Array(256);
  for (let i = 0; i < d.length; i += 4)
    bins[(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) | 0]++;
  const el = $('histPanel'), g = el.getContext('2d');
  g.clearRect(0, 0, el.width, el.height);
  let max = 0;
  for (const b of bins) max = Math.max(max, b);
  const pad = 6, plotW = el.width - pad * 2, plotH = el.height - pad * 2;
  g.strokeStyle = 'rgba(232,234,237,.18)';
  g.beginPath(); g.moveTo(pad, pad + plotH + 0.5); g.lineTo(pad + plotW, pad + plotH + 0.5); g.stroke();
  g.fillStyle = '#4a9eff';
  for (let i = 0; i < 256; i++) {
    const bh = max ? Math.log(1 + bins[i]) / Math.log(1 + max) * plotH : 0;
    g.fillRect(pad + i / 256 * plotW, pad + plotH - bh, Math.max(1, plotW / 256), bh);
  }
}

// Noise-reduction heat map: per-cell local-variance drop from #before to
// #after, blue where merging removed the most. Both are rendered crops of
// the same region, so a coarse downsample of each is enough.
function renderNR() {
  const b = $('before'), a = $('after');
  if (!b.width || !a.width || b.width !== a.width) return;
  // blank before canvas: the worker crop has not painted yet — redraw when it does
  const bg = b.getContext('2d').getImageData(b.width >> 1, b.height >> 1, 8, 8).data;
  let lum = 0;
  for (let i = 0; i < bg.length; i++) lum += bg[i];
  if (!lum) { window.addEventListener('before-shown', () => { if (!$('nrCanvas').hidden) renderNR(); }, { once: true }); return; }
  const s = Math.min(120 / b.width, 80 / b.height, 1);
  const w = Math.max(1, Math.round(b.width * s)), h = Math.max(1, Math.round(b.height * s));
  const luma = (cv) => {
    const off = document.createElement('canvas');
    off.width = w; off.height = h;
    const og = off.getContext('2d');
    og.drawImage(cv, 0, 0, w, h);
    const d = og.getImageData(0, 0, w, h).data;
    const out = new Float64Array(w * h);
    for (let i = 0, j = 0; i < d.length; i += 4, j++)
      out[j] = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return out;
  };
  const varAt = (m, x, y) => {
    let sum = 0, sum2 = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const v = m[yy * w + xx];
      sum += v; sum2 += v * v; n++;
    }
    if (!n) return 0;
    const mean = sum / n;
    return Math.max(0, sum2 / n - mean * mean);
  };
  const lb = luma(b), la = luma(a);
  const el = $('nrCanvas'), g = el.getContext('2d');
  el.width = w; el.height = h;
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const varB = varAt(lb, x, y), varA = varAt(la, x, y);
    const score = clamp((varB - varA) / Math.max(varB, 1e-3), 0, 1);
    const i = (y * w + x) * 4;
    img.data[i] = 74; img.data[i + 1] = 158; img.data[i + 2] = 255;
    img.data[i + 3] = Math.round(Math.min(1, score * 1.3) * 0.65 * 255);
  }
  g.putImageData(img, 0, 0);
  const lg = $('nrLegend').getContext('2d');
  lg.clearRect(0, 0, 150, 34);
  lg.font = '400 9px "JetBrains Mono", ui-monospace, monospace';
  lg.fillStyle = '#b8bcc2';
  lg.fillText('noise reduced', 6, 11);
  const grad = lg.createLinearGradient(6, 0, 144, 0);
  grad.addColorStop(0, 'rgba(74,158,255,.9)');
  grad.addColorStop(1, 'rgba(74,158,255,0)');
  lg.fillStyle = grad;
  lg.fillRect(6, 16, 138, 10);
}

// Movers map: cells where an included photo was left out of the merge (the
// per-cell exclusion mask), as an amber wash. #moverCanvas is the cell grid
// itself — one pixel per cell, CSS-scaled over the result like #nrCanvas.
function renderMovers() {
  const a = state.aligned;
  if (!a || !a.masks) return;
  const grids = a.masks.filter((m, i) => i !== a.refIndex && m && state.photos[i].include);
  const el = $('moverCanvas'), g = el.getContext('2d');
  const nx = grids.length ? Math.max(...grids.map((m) => m.nx)) : 1;
  const ny = grids.length ? Math.max(...grids.map((m) => m.ny)) : 1;
  el.width = nx; el.height = ny;
  const img = g.createImageData(nx, ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let masked = 0;
    for (const m of grids) {
      const ii = Math.min(i, m.nx - 1), jj = Math.min(j, m.ny - 1);
      if (!m.ok[jj * m.nx + ii]) masked++;
    }
    if (!masked) continue;
    const k = (j * nx + i) * 4;
    img.data[k] = 224; img.data[k + 1] = 179; img.data[k + 2] = 65;   // --soft
    img.data[k + 3] = Math.round((masked > 1 ? 0.75 : 0.6) * 255);
  }
  g.putImageData(img, 0, 0);
  const lg = $('moverLegend').getContext('2d');
  lg.clearRect(0, 0, 150, 34);
  lg.font = '400 9px "JetBrains Mono", ui-monospace, monospace';
  lg.fillStyle = '#b8bcc2';
  lg.fillText('left out of merge', 6, 11);
  const grad = lg.createLinearGradient(6, 0, 144, 0);
  grad.addColorStop(0, 'rgba(224,179,65,.9)');
  grad.addColorStop(1, 'rgba(224,179,65,0)');
  lg.fillStyle = grad;
  lg.fillRect(6, 16, 138, 10);
}

function updateStale() {
  if (!state.results) { $('stale').hidden = true; return; }
  const photosSame = state.aligned && state.aligned.key === photoKey();
  $('stale').hidden = state.busy || (photosSame && state.results.key === mergeKey());
  $('staleText').textContent = photosSame ? 'Settings changed since this merge.' : 'The photo list changed since this merge.';
}

const isSide = () => $('layout').value === 'side';
const compareMethods = () => state.results && state.results.modes.length > 1 && $('compareSel').value === 'methods';

// Crop rectangle (output pixels) for one pane at the chosen zoom.
function cropRect() {
  const r = state.results, box = $('compare').getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1, zv = $('zoom').value;
  const paneW = isSide() ? (box.width - 8) / 2 : box.width;
  if (zv === 'fit') {
    const s = Math.min(paneW / r.width, box.height / r.height);
    const q = Math.min(1, 2400 / r.width);            // cap view pixels on big results
    const w = Math.max(1, Math.round(r.width * q)), h = Math.max(1, Math.round(r.height * q));
    return { x: 0, y: 0, w, h, srcW: r.width, srcH: r.height, css: (r.width * s) / w, paneW, fit: true, offX: (paneW - r.width * s) / 2, offY: (box.height - r.height * s) / 2 };
  }
  const z = +zv;
  const w = Math.min(r.width, Math.floor(paneW * dpr / z)), h = Math.min(r.height, Math.floor(box.height * dpr / z));
  const x = Math.round(clamp(state.focus.x - w / 2, 0, r.width - w)), y = Math.round(clamp(state.focus.y - h / 2, 0, r.height - h));
  return { x, y, w, h, css: z / dpr, paneW };
}

function renderCompare() {
  const r = state.results;
  if (!r) return;
  const c = cropRect();
  if (c.w < 1 || c.h < 1) return;   // compare box not laid out yet
  $('compare').classList.toggle('side', isSide());
  for (const id of ['before', 'after']) {
    const el = $(id);
    el.width = c.w; el.height = c.h;
    el.style.width = `${c.w * c.css}px`; el.style.height = `${c.h * c.css}px`;
    el.style.left = c.fit ? `${c.offX}px` : '0';
    el.style.top = c.fit ? `${c.offY}px` : '0';
  }
  if (!c.fit) $('after').style.left = isSide() ? `${c.w * c.css + 8}px` : '0';
  $('after').style.clipPath = isSide() ? 'none' : $('after').style.clipPath; // setSplit's inline clip would hide the right pane
  $('nrCanvas').style.clipPath = isSide() ? 'none' : ($('nrCanvas').hidden ? 'none' : $('after').style.clipPath);
  $('moverCanvas').style.clipPath = isSide() ? 'none' : ($('moverCanvas').hidden ? 'none' : $('after').style.clipPath);
  const main = r[r.mainMode], other = r.modes[1] && r[r.modes[1]];
  $('after').getContext('2d').drawImage(main.canvas, c.x, c.y, c.srcW || c.w, c.srcH || c.h, 0, 0, c.w, c.h);
  $('tagAfter').textContent = `After: ${MODE_LABEL[r.mainMode]} of ${r.count} photos`;
  if (compareMethods()) {
    $('before').getContext('2d').drawImage(other.canvas, c.x, c.y, c.srcW || c.w, c.srcH || c.h, 0, 0, c.w, c.h);
    $('tagBefore').textContent = `${MODE_LABEL[r.modes[1]]} of ${r.count} photos`;
    window.dispatchEvent(new CustomEvent('before-shown'));
  } else {
    $('before').getContext('2d').clearRect(0, 0, c.w, c.h);
    $('tagBefore').textContent = state.aligned && state.aligned.raw ? 'Before: one RAW photo, demosaiced, enlarged 2×' : 'Before: one photo, enlarged 2×';
    worker.postMessage({ type: 'before', gen: runGen, id: ++state.beforeReq, x: c.fit ? 0 : c.x, y: c.fit ? 0 : c.y, width: c.fit ? state.results.width : c.w, height: c.fit ? state.results.height : c.h });
  }
  $('tagAfter').style.left = isSide() ? `${c.w * c.css + 16}px` : '';
  $('tagAfter').style.right = isSide() ? 'auto' : '';
  drawNavigator(c);
  const pct = +$('slider').value;
  $('compare').setAttribute('aria-label', compareLabel(pct));
  setSplit(pct);
}

// A spoken summary of the compare view, updated with the split.
function compareLabel(pct) {
  const r = state.results;
  const left = compareMethods() ? `${MODE_LABEL[r.modes[1]]} merge` : 'one photo enlarged 2×';
  return `Merge of ${r.count} photos. Left: ${left}. Right: ${MODE_LABEL[r.mainMode]} merge. Split at ${Math.round(pct)}%.`;
}

function drawNavigator(c) {
  const r = state.results, ov = $('overview'), g = ov.getContext('2d'), s = ov.width / r.width;
  g.drawImage(r[r.mainMode].canvas, 0, 0, ov.width, ov.height);
  const box = [c.x * s, c.y * s, Math.max(4, c.w * s), Math.max(4, c.h * s)];
  g.lineWidth = 4; g.strokeStyle = 'rgba(0,0,0,.8)'; g.strokeRect(...box);
  g.lineWidth = 2; g.strokeStyle = '#4a9eff'; g.strokeRect(...box);
}

function showBefore(msg) {
  if (msg.id !== state.beforeReq || compareMethods()) return;   // a newer crop was requested meanwhile
  const cv = $('before');
  const g = cv.getContext('2d');
  if (msg.width === cv.width && msg.height === cv.height) {
    g.putImageData(new ImageData(new Uint8ClampedArray(msg.buffer), msg.width, msg.height), 0, 0);
  } else {
    const off = document.createElement('canvas');
    off.width = msg.width; off.height = msg.height;
    off.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(msg.buffer), msg.width, msg.height), 0, 0);
    g.drawImage(off, 0, 0, cv.width, cv.height);
  }
  window.dispatchEvent(new CustomEvent('before-shown'));
}

function setSplit(pct) {
  if (isSide()) return;
  $('slider').setAttribute('aria-valuenow', String(Math.round(pct)));
  $('compare').setAttribute('aria-label', compareLabel(pct));
  const shown = state.holdBefore ? 100 : pct;
  $('after').style.clipPath = `inset(0 0 0 ${shown}%)`;
  const nr = $('nrCanvas');
  if (nr && !nr.hidden) nr.style.clipPath = `inset(0 0 0 ${shown}%)`;
  const mv = $('moverCanvas');
  if (mv && !mv.hidden) mv.style.clipPath = `inset(0 0 0 ${shown}%)`;
  $('handle').style.left = `${$('after').getBoundingClientRect().width * shown / 100}px`;
}

function moveFocusTo(e) {
  const rr = $('overview').getBoundingClientRect();
  state.focus = { x: clamp((e.clientX - rr.left) / rr.width, 0, 1) * state.results.width,
    y: clamp((e.clientY - rr.top) / rr.height, 0, 1) * state.results.height };
  renderCompare();
}

$('slider').addEventListener('input', (e) => setSplit(+e.target.value));
$('zoom').addEventListener('change', renderCompare);
$('layout').addEventListener('change', renderCompare);
$('compareSel').addEventListener('change', renderCompare);
$('btnHistogram').addEventListener('click', () => { const on=$('histPanel').hidden; if(on){ renderHistogram(); } $('histPanel').hidden=!on; $('btnHistogram').setAttribute('aria-pressed', String(on)); });
$('btnNR').addEventListener('click', () => { const on=$('nrCanvas').hidden; if(on){ renderNR(); $('nrCanvas').style.clipPath = $('after').style.clipPath; } $('nrCanvas').hidden=!on; $('nrLegend').hidden=!on; $('btnNR').setAttribute('aria-pressed', String(on)); });
$('btnMovers').addEventListener('click', () => { const on=$('moverCanvas').hidden; if(on){ renderMovers(); $('moverCanvas').style.clipPath = $('after').style.clipPath; } $('moverCanvas').hidden=!on; $('moverLegend').hidden=!on; $('btnMovers').setAttribute('aria-pressed', String(on)); });
// with mover removal off nothing was left out, so the movers map has nothing
// to show; close and disable the toggle until the next merge with it on
function updateMoversBtn() {
  const off = !$('noMovers').checked;
  $('btnMovers').disabled = off;
  $('btnMovers').title = off ? 'Nothing was left out of this merge.' : 'Show which areas were left out of the merge';
  if (off && !$('moverCanvas').hidden) $('btnMovers').click();
}
$('noMovers').addEventListener('change', () => { updateMoversBtn(); updateStale(); });
updateMoversBtn();
$('overview').addEventListener('pointerdown', (e) => { e.stopPropagation(); $('overview').setPointerCapture(e.pointerId); moveFocusTo(e); });
$('overview').addEventListener('pointermove', (e) => { if (e.buttons & 1) { e.stopPropagation(); moveFocusTo(e); } });
const splitTo = (e) => {
  const r = $('after').getBoundingClientRect();
  const pct = clamp((e.clientX - r.left) / r.width * 100, 0, 100);
  $('slider').value = pct; setSplit(pct);
};
$('compare').addEventListener('pointerdown', (e) => {
  if (isSide() || e.target === $('overview')) return;
  e.preventDefault();
  try { $('compare').setPointerCapture(e.pointerId); } catch { /* no capture */ }
  splitTo(e);
});
$('compare').addEventListener('pointermove', (e) => {
  if (!(e.buttons & 1) || isSide() || e.target === $('overview')) return;
  splitTo(e);
});
let resizeTimer = 0;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderCompare, 150); });

// Lightroom-style keys: hold \ for the single photo, Y toggles side by side,
// arrows move the split. Ignored while typing in a form control.
document.addEventListener('keydown', (e) => {
  if (!state.results || e.ctrlKey || e.metaKey || e.altKey || /^(SELECT|INPUT|TEXTAREA)$/.test(e.target.tagName) && e.target.id !== 'slider') return;
  if (e.key === '\\') { if (!state.holdBefore) { state.holdBefore = true; setSplit(+$('slider').value); } e.preventDefault(); }
  else if (e.key === 'y' || e.key === 'Y') { $('layout').value = isSide() ? 'split' : 'side'; renderCompare(); }
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.id !== 'slider') {
    const v = clamp(+$('slider').value + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 5), 0, 100);
    $('slider').value = v; setSplit(v); e.preventDefault();
  }
});
document.addEventListener('keyup', (e) => {
  if (e.key === '\\' && state.holdBefore) { state.holdBefore = false; setSplit(+$('slider').value); }
});

// ---------- save ----------

function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function writeFile(path, bytes) {
  const id = await tiny.api.call('saveBegin', { path });
  try {
    for (let o = 0; o < bytes.length; o += CHUNK) {
      setProgress(o / bytes.length);
      await tiny.api.call('saveChunk', { id, b64: toBase64(bytes.subarray(o, o + CHUNK)) });
    }
    return await tiny.api.call('saveEnd', { id });
  } catch (e) {
    await tiny.api.call('saveAbort', { id });
    throw e;
  }
}

// EXIF (camera, lens, date, exposure) from the reference photo: an APP1
// payload for the saved file, or null when there is none.
async function exifPayload() {
  const ref = state.photos[state.results.refIndex];
  if (ref && ref.raw && ref.meta) {
    return EXIF.buildApp1({ ...ref.meta, software: `Burst Super-Res ${VERSION}`, width: state.results.width, height: state.results.height });
  }
  if (!ref || !/\.jpe?g$/i.test(ref.path)) return null;
  try {
    const b64 = await tiny.api.call('readHead', { path: ref.path });
    const head = Uint8Array.fromBase64 ? Uint8Array.fromBase64(b64) : fromBase64(b64);
    const app1 = EXIF.extractApp1(head);
    return app1 ? EXIF.patchApp1(app1, { width: state.results.width, height: state.results.height }) : null;
  } catch {
    return null;   // saving matters more than the metadata
  }
}

async function withExif(bytes, kind) {
  const payload = await exifPayload();
  if (!payload) return bytes;
  return kind === 'png' ? EXIF.insertPngExif(bytes, payload) : EXIF.insertApp1(bytes, payload);
}

async function save(kind, path) {
  if (!state.results || state.busy) return;
  const ext = kind === 'png' ? 'png' : 'jpg';
  path = path || await tiny.dialog.saveFile({ types: [ext] });
  if (!path) return;
  if (!/\.(jpe?g|png)$/i.test(path)) path += '.' + ext;
  setBusy(true); setProgress(0);
  setStatus(`Encoding ${ext.toUpperCase()}…`);
  try {
    const canvas = state.results[state.results.mainMode].canvas;
    const blob = await new Promise((ok, bad) => canvas.toBlob(
      (b) => (b ? ok(b) : bad(new Error('the encoder returned nothing'))), kind === 'png' ? 'image/png' : 'image/jpeg', 0.95));
    let bytes = new Uint8Array(await blob.arrayBuffer());
    bytes = await withExif(bytes, kind);
    setStatus('Writing file…');
    const size = await writeFile(path, bytes);
    setBusy(false); setProgress(null);
    const saved = `Saved ${(size / 1048576).toFixed(1)} MB as ${fileName(path)}.`;
    const next = ' If something moved, try Median; or adjust sharpening and merge again.';
    if (tiny.web) {
      $('status').textContent = saved + next;
    } else {
      $('status').innerHTML = `${saved} <a href="#" id="reveal">Show in folder</a>${esc(next)}`;
      $('reveal').onclick = (e) => { e.preventDefault(); tiny.app.shell.reveal(path); };
    }
    return path;
  } catch (e) {
    fail('Save failed: ' + ((e && e.message) || e));
  }
}

// ---------- wiring ----------

$('pick').addEventListener('click', pickPhotos);
$('pickFolder').addEventListener('click', pickFolder);
$('merge').addEventListener('click', runMerge);
$('remerge').addEventListener('click', runMerge);
$('cancel').addEventListener('click', cancelMerge);
$('mode').addEventListener('change', () => { modeTouched = true; renderList(); updateStale(); updateHints(); });
$('compareMethods').addEventListener('change', updateStale);
$('sharpen').addEventListener('change', () => { sharpenTouched = true; updateStale(); updateHints(); });
$('saveJpg').addEventListener('click', () => save('jpg'));
$('savePng').addEventListener('click', () => save('png'));
document.querySelectorAll('a[data-url]').forEach((a) => a.addEventListener('click', (e) => {
  e.preventDefault(); tiny.app.shell.open(a.dataset.url);
}));

const drop = $('drop');
function showDragOverlay(on) {
  drop.classList.toggle('over', on);
  $('dragOverlay').hidden = !on || state.busy;
}
tiny.win.onDrop((paths) => { showDragOverlay(false); if (!state.busy) addDropped(paths); });
document.addEventListener('dragover', (e) => { e.preventDefault(); if (state.busy) return; const t = e.dataTransfer && e.dataTransfer.types; if (!t || [...t].includes('Files')) showDragOverlay(true); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) showDragOverlay(false); });
document.addEventListener('drop', () => showDragOverlay(false));

function about() {
  tiny.dialog.alert(`Burst Super-Res ${VERSION}`,
    'Merges a burst of photos of a still scene into one image with twice the width and height.\n\n' +
    'A free tool by Do Code That Matters.\n\n' +
    `How it works and why it helps: ${BLOG_URL}`);
}

function shortcuts() {
  tiny.dialog.alert('Keyboard shortcuts',
    'Hold \\ : see one photo.\nY : split / side by side.\nArrow keys : move the split.');
}

tiny.menu.set([
  { title: 'File', items: [
    { id: 'open', label: 'Add Photos…', key: 'o' },
    { id: 'openFolder', label: 'Add Folder…' },
    { id: 'saveJpg', label: 'Save as JPEG…', key: 's' },
    { id: 'savePng', label: 'Save as PNG…' },
  ] },
  { title: 'Help', items: [
    { id: 'post', label: 'The Blog Post Behind This' },
    { id: 'shortcuts', label: 'Keyboard Shortcuts' },
    { id: 'about', label: 'About Burst Super-Res' },
    { id: 'site', label: 'docodethatmatters.com' },
  ] },
]);
tiny.menu.on((id) => {
  if (id === 'open') pickPhotos();
  else if (id === 'openFolder') pickFolder();
  else if (id === 'saveJpg') save('jpg');
  else if (id === 'savePng') save('png');
  else if (id === 'post') tiny.app.shell.open(BLOG_URL);
  else if (id === 'shortcuts') shortcuts();
  else if (id === 'about') about();
  else if (id === 'site') tiny.app.shell.open(SITE_URL);
});

renderList();
updateHints();

// ---------- scene guides ----------
// Chips pick a scene; its guide shows under the chips, above the settings.
// Remembered so the app opens on the scene you shoot. The picker shows only
// in the web build (style.css hides it; web.css shows it).
function renderSceneSelect(active) {
  $('sceneSel').innerHTML = '<option value="">General</option>' +
    SCENES.SCENES.map((s) => `<option value="${s.id}"${s.id === active ? ' selected' : ''} title="${esc(s.pitch)}">${esc(s.label)}</option>`).join('');
  const sc = SCENES.SCENES.find((s) => s.id === active);
  $('scenePitch').textContent = sc ? sc.pitch : '';
}
function applyScene(id) {
  const g = $('sceneGuide');
  renderSceneSelect(id);
  if (id) {
    g.innerHTML = SCENES.guideHtml(id);
    g.hidden = false;
    const sc = SCENES.SCENES.find((s) => s.id === id);
    if (sc && sc.sharpen && !sharpenTouched) { $('sharpen').value = sc.sharpen; updateHints(); }
    if (sc && sc.mode && !modeTouched) { $('mode').value = sc.mode; updateHints(); }
  } else {
    g.hidden = true; g.innerHTML = '';
  }
}
$('sceneSel').addEventListener('change', (e) => {
  applyScene(e.target.value);
  dismissGuideHint();
  stored.set('scene', e.target.value || '');
  window.dispatchEvent(new CustomEvent('scene-select', { detail: { scene: e.target.value || 'general' } }));
});
applyScene(stored.get('scene') || '');

// Smoke test: BURST_SELFTEST='{"photos":[...],"mode":"mean","compare":true,"out":"/tmp/x.jpg","focus":[x,y],
// "split":50,"layout":"side","compareSel":"methods","untick":[2],"fullscreen":true,"holdMs":8000}'
// drives the real UI end to end, stores timings, and quits. Off unless the env var is set.
tiny.api.call('selftestConfig').then(async (cfg) => {
  if (!cfg) return;
  if (cfg.workers != null) window.forceWorkers = cfg.workers;
  const report = { ok: false, ua: navigator.userAgent, dpr: window.devicePixelRatio };
  const when = (ev) => new Promise((ok) => window.addEventListener(ev, ok, { once: true }));
  const stage = (name) => tiny.store.set('selftest-stage', { name, at: Date.now() });   // last step reached, for hangs
  await stage('start');
  try {
    if (cfg.fullscreen) { tiny.win.setFullscreen(true); await new Promise((ok) => setTimeout(ok, 800)); }
    let t = performance.now();
    await (cfg.drop ? addDropped(cfg.drop) : addPaths(cfg.photos));
    if (cfg.pickBurst != null) { $('burstList').querySelectorAll('button')[cfg.pickBurst].click(); await state.adding; }
    report.addMs = Math.round(performance.now() - t);
    report.added = state.photos.map((p) => p.name);
    report.estimate = $('estimate').textContent;
    await stage('added ' + state.photos.length);
    if (cfg.stopAfterAdd) { report.ok = true; report.bursts = $('burstsTitle').textContent; throw null; }
    $('mode').value = cfg.mode || 'mean';
    $('compareMethods').checked = !!cfg.compare;
    if (cfg.sharpen != null) { $('sharpen').value = String(cfg.sharpen); sharpenTouched = true; }
    report.sharpenSetting = $('sharpen').value;
    t = performance.now();
    let ended = when('merge-end');
    onStage = stage;
    runMerge();
    let end = await ended;
    if (!end.detail.ok) throw new Error(end.detail.message);
    if (cfg.untick) {
      for (const i of cfg.untick) state.photos[i].include = false;
      renderList(); updateStale();
      report.staleShown = !$('stale').hidden;
      ended = when('merge-end'); runMerge(); end = await ended;
      if (!end.detail.ok) throw new Error(end.detail.message);
    }
    report.mergeMs = Math.round(performance.now() - t);
    report.status = $('status').textContent;
    report.dims = $('dims').textContent;
    report.exposure = state.aligned && state.aligned.exposure;
    report.added = state.photos.map((p) => `${p.name} ${p.width}x${p.height}${p.raw ? ' RAW' : ''}`);
    report.using = $('using').textContent;
    report.summary = $('summary').textContent;
    report.diff = $('diff').textContent;
    report.photos = state.photos.map((p, i) => `${p.name}: ${i === state.aligned.refIndex ? 'reference' : `${p.detail.verdict} ${p.detail.err.toFixed(2)} px ${p.detail.mode}`}${p.include ? '' : ' (unticked)'}`);
    report.warnings = [...document.querySelectorAll('#warnings summary')].map((p) => p.textContent);
    report.staleAfter = !$('stale').hidden;
    await stage('merge ok');
    if (cfg.layout) $('layout').value = cfg.layout;
    if (cfg.compareSel) $('compareSel').value = cfg.compareSel;
    if (cfg.focus || cfg.layout || cfg.compareSel) {
      const shown = when('before-shown');
      if (cfg.focus) state.focus = { x: cfg.focus[0], y: cfg.focus[1] };
      renderCompare();
      await shown;
      await stage('before shown');
    }
    if (cfg.split != null) { $('slider').value = cfg.split; setSplit(cfg.split); }
    t = performance.now();
    if (cfg.out) report.saved = await save(/\.png$/i.test(cfg.out) ? 'png' : 'jpg', cfg.out);
    report.saveMs = Math.round(performance.now() - t);
    report.ok = !!report.saved || !cfg.out;
  } catch (e) {
    if (e !== null) report.error = String(e);   // null = stopped on purpose
  }
  await tiny.store.set('selftest', report);
  if (cfg.holdMs) await new Promise((ok) => setTimeout(ok, cfg.holdMs));
  if (cfg.quit !== false) tiny.quit();
});

// iOS note: surfaces where the camera button is absent (no ImageCapture).
// camera.js is web-only; desktop never loads it and this stays silent.
window.addEventListener('load', () => {
  try {
    if (typeof createCameraBurst !== 'function') return;
    if (!matchMedia('(pointer: coarse)').matches) return;
    if (globalThis.ImageCapture) return;
    if (document.getElementById('iosNote')) return;
    const p = document.createElement('p');
    p.id = 'iosNote';
    p.className = 'advice';
    p.textContent = createCameraBurst.cameraSupportNote();
    $('drop').insertAdjacentElement('afterend', p);
  } catch { /* never block the app */ }
});
