/* camera.js: shoot a burst with the phone camera in the PWA (web version
 * only; tools/build-web.js loads it after app.js). The core is a pure
 * sequencer over injectable deps so it runs under node:test with a mocked
 * camera; the DOM overlay below only exists in a browser that supports
 * ImageCapture and reports a coarse pointer (a phone or tablet).
 */
function createCameraBurst(deps = {}) {
  const media = deps.media || globalThis.navigator?.mediaDevices;
  const ImageCaptureCtor = deps.ImageCaptureCtor || globalThis.ImageCapture;
  const delay = deps.delay || ((ms) => new Promise((ok) => setTimeout(ok, ms)));

  const timeout = deps.timeout || ((ms = 4000) => new Promise((ok) => setTimeout(ok, ms)));
  let stream = null, capture = null, aborted = false;

  async function open(opts = {}) {
    // Some Android builds hang or reject facingMode; retry without it after
    // a short timeout, and stop the late stream's tracks so no camera stays
    // open if the hung request ever resolves.
    const want = opts.deviceId
      ? { video: { deviceId: { exact: opts.deviceId } } }
      : { video: { facingMode: 'environment' } };
    const env = media.getUserMedia(want);
    try {
      stream = await Promise.race([env, timeout().then(() => { throw new Error('timeout'); })]);
    } catch {
      // The late fallback stream could hang too: bound it the same way, and
      // stop whichever request (first or fallback) ever resolves.
      try {
        stream = await Promise.race([
          media.getUserMedia({ video: true }),
          timeout().then(() => { throw new Error('timeout'); }),
        ]);
      } catch (e) {
        env.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
        throw e;
      }
      env.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
    }
    capture = new ImageCaptureCtor(stream.getVideoTracks()[0]);
    baseSize = null;
    if (opts.maxRes) await applyMax(true);
    return stream;
  }

  // Full-resolution stills where the camera reports a size range (a 50 MP
  // sensor offers one); applyMax(false) restores the preview's size. A
  // camera that exposes no range is left untouched: takePhoto still works.
  let baseSize = null;
  async function applyMax(on) {
    try {
      if (on) {
        const caps = await capture.getPhotoCapabilities();
        if (!baseSize) baseSize = await capture.getPhotoSettings();
        await capture.setOptions({ imageWidth: caps.imageWidth.max, imageHeight: caps.imageHeight.max });
      } else if (baseSize) {
        await capture.setOptions({ imageWidth: baseSize.imageWidth, imageHeight: baseSize.imageHeight });
        // baseSize only held the first reading, so drop it: the next Max
        // capture re-reads the preview's current size instead of restoring
        // a stale one.
        baseSize = null;
      }
    } catch { /* no size control on this camera */ }
  }

  // Freeze exposure at what the preview settled on, so 6 frames share one
  // exposure. Platforms without manual exposure (iOS Safari) just keep
  // continuous auto-exposure: brightness matching in the merge evens it.
  // Each lock is its own try: a platform that supports focus but not manual
  // exposure (or neither) still keeps whatever it can. Continuous auto keeps
  // the rest, and brightness matching in the merge evens any flicker.
  async function lockExposure() {
    const track = stream.getVideoTracks()[0];
    const s = track.getSettings();
    try {
      await track.applyConstraints({
        advanced: [{ exposureMode: 'manual', exposureTime: s.exposureTime, iso: s.iso }],
      });
    } catch { /* no manual exposure here */ }
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'manual' }] });
    } catch { /* no manual focus here */ }
  }

  async function shootBurst({ count, onShot }) {
    const total = Math.max(4, Math.min(8, count));
    aborted = false;
    const files = [];
    let failed = 0;
    for (let i = 1; i <= total; i++) {
      if (aborted) { close(); const e = new Error('Cancelled'); e.name = 'AbortError'; throw e; }
      try {
        const blob = await capture.takePhoto();
        // A shot in flight when Cancel lands must not be saved.
        if (aborted) { close(); const e = new Error('Cancelled'); e.name = 'AbortError'; throw e; }
        files.push(new File([blob], `burst-${i}.jpg`, { type: 'image/jpeg' }));
        onShot(i, total);
      } catch { failed++; }
      await delay(150);
    }
    // Cancel may land during the last shot or its pause: honour it.
    if (aborted) { close(); const e = new Error('Cancelled'); e.name = 'AbortError'; throw e; }
    if (files.length < 2) {
      close();
      const e = new Error('Too few shots came out');
      e.min = true; e.shots = files.length; e.failed = failed;
      throw e;
    }
    return { files, shots: files.length, failed };
  }

  function abort() {
    aborted = true;
    // The last shot may still be in flight; tell ImageCapture to stop it
    // too (rejects when idle, so guarded).
    try { capture && capture.abort(); } catch { /* already done */ }
  }

  function close() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; capture = null; }
  }

  return { open, close, shootBurst, lockExposure, applyMax, abort };
}
// Video inputs from an enumerateDevices list, in enumeration order.
// Front-facing cameras are dropped once labels are known; before permission
// fills them in, keep every video input so the first capture still works.
createCameraBurst.listRearCameras = (devices) => {
  const cams = devices.filter((d) => d.kind === 'videoinput');
  const rear = cams.filter((d) => !/\bfront\b/i.test((d && d.label) || ''));
  return rear.length ? rear : cams;
};
// Full-resolution stills are ~4x the pixels: cap the burst so 4 frames
// still fit under the app's canvas ceiling on a phone.
createCameraBurst.capCount = (n, fullRes) => (fullRes ? Math.min(4, n) : n);
// 4..8 integers pass; anything else (99, 2, 5.5, junk) falls back to 6.
createCameraBurst.sanitizeCount = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 4 && n <= 8 ? n : 6;
};
// Plain note for where the camera button can't appear (iOS Safari has no
// ImageCapture). Surfacing it in the UI needs an app.js/index.html change.
createCameraBurst.cameraSupportNote = () =>
  'Camera capture needs Chrome on Android. On iPhone, shoot a burst in your camera app and drop the photos here.';
// Button text for a lens from its enumerateDevices label, vendor noise
// stripped ("camera2 0, facing back" -> "back"); falls back to "Back". When
// several rear lenses are listed they are numbered ("Back 1", "Back 2"),
// optionally with the cleaned label ("Back 1 · ultrawide").
createCameraBurst.lensLabel = (d, i, total) => {
  const clean = ((d && d.label) || '')
    .replace(/^\s*camera\d*\s*[\d,:-]*\s*/i, '')
    .replace(/\bfacing\b\s*/gi, '')
    .replace(/\s*[-–—]\s*[^-–—]*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (total > 1) return 'Back ' + (i + 1) + (clean && !/^back$/i.test(clean) ? ` · ${clean}` : '');
  return titleCase(clean) || 'Back';
};
// The cleaned label is just the facing direction ("back"); keep its capital
// letter, since it is the only text left when the vendor label is noise.
const titleCase = (s) => s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s;
// Pre-merge memory guard: many big stills can blow a phone's canvas ceiling.
// Returns a plain warning line or null; never blocks the merge.
createCameraBurst.mergeGuard = (shots, totalBytes) =>
  shots >= 6 && totalBytes > 12 * 1024 * 1024
    ? `${shots} full-size shots may be too much for this phone. Try 4 frames?`
    : null;
if (typeof module === 'object' && module.exports) module.exports = createCameraBurst;

// ---------- browser overlay ----------
// Phones only: needs ImageCapture and a coarse pointer, and the app's
// pipeline globals (addPaths, runMerge, setStatus, tiny), which only exist
// once app.js has run. Desktop never gets past this guard.
if (typeof module === 'undefined' && globalThis.ImageCapture &&
    matchMedia('(pointer: coarse)').matches && typeof addPaths === 'function') {
  (() => {
    const readCount = () => {
      let v = null;
      try { v = localStorage.getItem('burstCount'); } catch { /* not persisted */ }
      return createCameraBurst.sanitizeCount(v ?? 6);
    };
    let cam = null, burstCount = readCount(), cancelRequested = false, shortfall = 0;

    // Full-resolution stills: remembered; a phone with a 50 MP sensor
    // offers it through getPhotoCapabilities, others silently do not.
    let fullRes = false;
    try { fullRes = localStorage.getItem('camFullRes') === '1'; } catch { /* not persisted */ }

    const overlay = document.createElement('div');
    overlay.id = 'camOverlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML =
      '<video id="camVideo" autoplay playsinline muted></video>' +
      '<p id="camStatus" aria-live="polite"></p>' +
      '<div id="camLenses" class="cam-row"></div>' +
      '<div id="camCounts" class="cam-row"></div>' +
      '<div class="cam-actions"><button id="camCancel">Cancel</button>' +
      '<button id="camShutter" aria-label="Shoot burst"></button></div>';
    document.body.append(overlay);
    const $ = (id) => document.getElementById(id);

    let lenses = [], lensIdx = 0;
    function renderLenses() {
      // rear cameras only; a dropdown when there is a real choice
      const sel = lenses.length < 2 ? '' :
        `<label class="cam-field">Camera <select id="camLensSel">${lenses.map((d, i) =>
          `<option value="${i}"${i === lensIdx ? ' selected' : ''}>${createCameraBurst.lensLabel(d, i, lenses.length)}</option>`).join('')}</select></label>`;
      $('camLenses').innerHTML = sel +
        `<button class="cam-lens${fullRes ? ' on' : ''}" data-full="1" title="Largest still size, fewer frames">Max res</button>`;
    }
    async function restart() {
      if (cam) { cam.abort(); cam.close(); cam = null; }
      await start(lenses[lensIdx] && lenses[lensIdx].deviceId);
    }

    function renderCounts() {
      const nums = fullRes ? [4] : [4, 5, 6, 7, 8];
      burstCount = createCameraBurst.capCount(burstCount, fullRes);
      $('camCounts').innerHTML = `<label class="cam-field">Frames <select id="camCountSel">${nums.map((n) =>
        `<option value="${n}"${n === burstCount ? ' selected' : ''}>${n}</option>`).join('')}</select></label>` +
        (fullRes ? '<span class="cam-note">fewer frames at full size</span>' : '');
    }
    const setStatus = (t) => { $('camStatus').textContent = t; };

    // Entry points: a button in the drop zone, and the Night guide's.
    const openBtn = document.createElement('button');
    openBtn.id = 'camOpen';
    openBtn.textContent = 'Shoot a burst with the camera';
    document.getElementById('drop')?.append(openBtn);

    async function start(deviceId) {
      if (cam || state.busy) return;   // no double permission prompt, no opening mid-merge
      try {
        cam = createCameraBurst();
        const stream = await cam.open({ deviceId, maxRes: fullRes });
        $('camVideo').srcObject = stream;
        // device labels only appear after permission; list the rear cameras once
        if (!lenses.length && navigator.mediaDevices.enumerateDevices) {
          try { lenses = createCameraBurst.listRearCameras(await navigator.mediaDevices.enumerateDevices()); } catch { /* keep empty */ }
        }
        renderLenses();
        renderCounts();
        setStatus(fullRes ? 'Full size: 4 frames max. Hold still between shots so they line up.'
          : 'Hold steady. Pick the frame count, then tap the shutter.');
        overlay.hidden = false;
        $('camShutter').focus();
      } catch (e) {
        if (cam) { cam.close(); cam = null; }
        const denied = e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError');
        window.dispatchEvent(new CustomEvent('camera-end', { detail: { ok: false, code: denied ? 'denied' : 'unsupported', shots: 0, failed: 0, ms: 0 } }));
        window.setStatus(denied ? 'Camera blocked — allow camera access and try again.' : 'Could not use the camera on this device.', true);
      }
    }

    async function shoot() {
      const c = cam;   // the local handle: Cancel clears the shared one
      $('camShutter').disabled = true;
      const t0 = performance.now();
      cancelRequested = false;
      window.dispatchEvent(new CustomEvent('camera-shoot', { detail: { count: burstCount } }));
      try {
        await c.lockExposure();
        for (let n = 3; n >= 1 && !cancelRequested; n--) { setStatus(n + '…'); await new Promise((ok) => setTimeout(ok, 500)); }
        if (cancelRequested) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
        const r = await c.shootBurst({ count: burstCount, onShot: (i, total) => setStatus(`Shot ${i} of ${total}`) });
        c.close();
        overlay.hidden = true;
        window.dispatchEvent(new CustomEvent('camera-end', { detail: { ok: true, code: 'ok', shots: r.shots, failed: r.failed, ms: Math.round(performance.now() - t0) } }));
        $('mode').value = 'mean'; updateHints();
        shortfall = r.failed;
        state.photos = [];   // a fresh burst merges alone, never on top of old photos
        const warn = createCameraBurst.mergeGuard(r.shots, r.files.reduce((n, f) => n + f.size, 0));
        if (warn) window.setStatus(warn);   // warn only; the merge still runs
        await addPaths(tiny.addFiles(r.files));
        $('merge').click();   // the real button, so merge timing and analytics match a user merge
      } catch (e) {
        const cancelled = e && e.name === 'AbortError';   // the Cancel button owns that event
        c.close();
        overlay.hidden = true;
        if (!cancelled) {
          const shots = e && e.shots != null ? e.shots : 0;
          window.dispatchEvent(new CustomEvent('camera-end', { detail: { ok: false, code: 'shot_error', shots, failed: burstCount - shots, ms: Math.round(performance.now() - t0) } }));
          window.setStatus(shots === 1 ? 'Only one shot came out. Try again, holding steadier.' : 'No shots came out. Try again, holding steadier.', true);
        }
      } finally {
        if (cam === c) cam = null;
        $('camShutter').disabled = false;
      }
    }

    // A shortfall during the burst is erased by the merge status within
    // milliseconds, so say it on the merge's own line, where it stays.
    window.addEventListener('merge-end', () => {
      if (!shortfall) return;
      $('summary').textContent += ` (only ${burstCount - shortfall} of ${burstCount} shots came out)`;
      shortfall = 0;
    });

    overlay.addEventListener('click', (e) => {
      if (e.target.closest('[data-full]')) {
        fullRes = !fullRes;
        try { localStorage.setItem('camFullRes', fullRes ? '1' : '0'); } catch { /* not persisted */ }
        renderLenses(); renderCounts(); restart(); return;
      }
      if (e.target === $('camShutter')) shoot();
      else if (e.target === $('camCancel')) cancel();
    });
    overlay.addEventListener('change', (e) => {
      if (e.target.id === 'camLensSel') { lensIdx = +e.target.value; restart(); }
      else if (e.target.id === 'camCountSel') {
        burstCount = +e.target.value;
        try { localStorage.setItem('burstCount', burstCount); } catch { /* not persisted */ }
      }
    });
    function cancel() {
      cancelRequested = true;
      if (cam) { cam.abort(); cam.close(); cam = null; }
      overlay.hidden = true;
      window.dispatchEvent(new CustomEvent('camera-end', { detail: { ok: false, code: 'cancelled', shots: 0, failed: 0, ms: 0 } }));
    }
    // Escape closes the overlay like Cancel does.
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !overlay.hidden) cancel();
    });
    // leaving the page with the overlay open must release the camera
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden || !cam) return;
      cam.abort(); cam.close(); cam = null;
      overlay.hidden = true;
    });
    openBtn.addEventListener('click', start);
    document.addEventListener('click', (e) => { if (e.target.closest('.scene-shoot')) start(); });
    document.body.classList.add('has-camera');   // CSS reveals .scene-shoot only with this
  })();
}
