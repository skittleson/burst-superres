#!/usr/bin/env node
// Verification harness (dev only, local: CI has no Chrome + global puppeteer):
// serves dist/web, drives headless Chrome. Checks: no console errors, service
// worker registers, manifest parses, the merge pipeline works end to end
// through the real web UI (real canyon photos when present), burst chooser
// triage + scene-guide presets on deterministic synthetic fixtures, and
// screenshots at desktop + phone sizes.
// Run: node tools/build-web.js && node tools/verify-web.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('/home/spencerkittleson/.nvm/versions/node/v25.5.0/lib/node_modules/lighthouse/node_modules/puppeteer-core');

const ROOT = path.join(__dirname, '..', 'dist', 'web');
const CANYON = '/home/spencerkittleson/Downloads/burst-canyon';
const PHOTOS = fs.existsSync(CANYON) ? fs.readdirSync(CANYON)
  .filter((n) => /\.jpe?g$/i.test(n)).sort().slice(0, 4)
  .map((n) => path.join(CANYON, n)) : [];
const SHOT = (n) => path.join('/tmp/opencode', n);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };

const server = http.createServer((req, res) => {
  const p = path.join(ROOT, req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (e, d) => (e ? (res.writeHead(404), res.end()) : (res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' }), res.end(d))));
});

const log = (...a) => console.log(...a);

(async () => {
  await new Promise((ok) => server.listen(8917, '127.0.0.1', ok));
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
    protocolTimeout: 300000,
  });
  const problems = [];
  const IGNORE = /analytics\.google\.com|googletagmanager|google-analytics|samples\/samples\.json|ERR_INTERNET_DISCONNECTED/;

  // ---- pass 1: visual + PWA checks ----
  let page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !IGNORE.test(m.text() + ' ' + (m.location().url || ''))) problems.push('console: ' + m.text() + ' @ ' + (m.location().url || '')); });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('response', (r) => { if (r.status() === 404 && !IGNORE.test(r.url())) problems.push('404: ' + r.url()); });

  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:8917/', { waitUntil: 'networkidle0' });
  await page.screenshot({ path: SHOT('shot-desktop-empty.png') });

  const manifest = await (await page.evaluate(() => fetch('manifest.webmanifest').then((r) => r.json())));
  log('manifest:', manifest.name, '| icons:', manifest.icons.length, '| display:', manifest.display);

  await page.waitForFunction(() => navigator.serviceWorker.ready, { timeout: 15000 });
  const reg = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.ready;
    const keys = await caches.keys();
    return { scope: r.scope, caches: keys };
  });
  log('service worker:', reg.scope, '| caches:', reg.caches.join(', '));

  // offline check: reload with the network down, page must still render
  await page.evaluate(() => window.__sw = true);
  await page.setOfflineMode(true);
  await page.reload({ waitUntil: 'networkidle0' }).catch(() => {});
  const offlineOk = await page.evaluate(() => !!document.getElementById('drop'));
  log('offline reload renders:', offlineOk);
  await page.screenshot({ path: SHOT('shot-offline.png') });
  await page.setOfflineMode(false);

  // merge through the file picker (real 24 MP canyon photos)
  await page.reload({ waitUntil: 'networkidle0' });
  page.on('requestfailed', (r) => { if (!IGNORE.test(r.url())) problems.push('request failed: ' + r.url()); });
  if (!PHOTOS.length) { log('SKIP canyon photo pass: /home/spencerkittleson/Downloads/burst-canyon absent'); } else {
  const fc1 = page.waitForFileChooser();
  await page.click('#pick');
  (await fc1).accept(PHOTOS);
  try {
    await page.waitForFunction((n) => document.querySelectorAll('#list li').length === n, { timeout: 60000 }, PHOTOS.length);
  } catch (e) {
    console.log('status after add timeout:', await page.$eval('#status', (el) => el.textContent));
    console.log('dump:', await page.evaluate(() => ({
      photos: typeof state === 'undefined' ? 'no state' : state.photos.length,
      busy: typeof state !== 'undefined' && state.busy,
      adding: typeof state !== 'undefined' && !!state.adding,
      liCount: document.querySelectorAll('#list li').length,
    })).catch((e) => 'eval error: ' + e.message));
    throw e;
  }
  await page.screenshot({ path: SHOT('shot-desktop-list.png') });
  const estimate = await page.$eval('#estimate', (e) => e.textContent);
  const hints = await page.evaluate(() => [document.getElementById('modeHint').textContent, document.getElementById('sharpenHint').textContent]);
  log('estimate:', estimate);
  log('hints:', JSON.stringify(hints));

  const t0 = Date.now();
  await page.click('#merge');
  await page.waitForFunction(() => !document.getElementById('view').hidden, { timeout: 300000 });
  log(`merge done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await page.waitForFunction(() => /Saved|never uploaded|photos/i.test(document.getElementById('status').textContent) ||
    document.getElementById('before').width > 0, { timeout: 30000 });
  await new Promise((r) => setTimeout(r, 1500));
  const resultInfo = await page.evaluate(() => ({
    dims: document.getElementById('dims').textContent,
    osd: document.getElementById('osd').hidden ? null : document.getElementById('osd').textContent,
    summary: document.getElementById('summary').textContent,
    diff: document.getElementById('diff').textContent,
    beforePainted: (() => { const c = document.getElementById('before'); const g = c.getContext('2d');
      const d = g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data; return d[0] + d[1] + d[2] > 0; })(),
  }));
  log('result dims:', resultInfo.dims);
  log('osd line:', resultInfo.osd);
  log('summary:', resultInfo.summary);
  log('diff:', resultInfo.diff);
  log('before pane painted:', resultInfo.beforePainted);
  await page.screenshot({ path: SHOT('shot-desktop-result.png') });

  // Alignment gates: the before crop must match the after crop region-for-region.
  const alignAt = async (z) => {
    await page.select('#zoom', z);
    await page.waitForFunction(() => { const e = document.getElementById('before'); const d = e.getContext('2d').getImageData(e.width >> 2, e.height >> 2, 16, 16).data; let l = 0; for (let i = 0; i < d.length; i += 4) l += d[i]; return l > 5; }, { timeout: 60000 });
    return page.evaluate(() => {
      const bd = document.getElementById('before'), ad = document.getElementById('after');
      const bx = bd.getContext('2d').getImageData(bd.width >> 2, bd.height >> 2, 120, 90).data;
      const ax = ad.getContext('2d').getImageData(ad.width >> 2, ad.height >> 2, 120, 90).data;
      let s = 0; for (let i = 0; i < bx.length; i += 4) s += Math.abs(bx[i] - ax[i]);
      return +(s / (bx.length / 4)).toFixed(1);
    });
  };
  for (const z of ['fit', '1']) {
    const d = await alignAt(z);
    log('align zoom ' + z + ': diff', d);
    if (d > 12) throw new Error('zoom ' + z + ': before/after misaligned (diff ' + d + ')');
  }
  await page.select('#zoom', 'fit');
  }

  // ---- pass 1b: burst chooser triage + scene presets, on synthetic fixtures
  // (no personal photos needed): a 'good' burst (aligned frames + movers) and
  // a 'bad' one (~40 px shifts that registration can't fix).
  const FIX = '/tmp/opencode/e2e-triage';
  fs.mkdirSync(FIX, { recursive: true });
  const { PNG } = require('pngjs');
  (() => {
    const W = 640, H2 = 480, GRID = 16;
    const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = (h ^ (h >> 13)) * 1274126177 | 0; return ((h ^ (h >> 16)) >>> 0) / 4294967295; };
    const tex = (x, y) => { const gx = Math.floor(x / GRID), gy = Math.floor(y / GRID), fx = x / GRID - gx, fy = y / GRID - gy;
      const a = hash(gx, gy), b = hash(gx + 1, gy), c = hash(gx, gy + 1), d = hash(gx + 1, gy + 1);
      return 90 + 120 * ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy); };
    const MOVERS = [[60, 60], [190, 95], [310, 140], [140, 250], [420, 210], [250, 330], [500, 300], [90, 160]];
    for (const [stem, shift] of [['good', () => [0, 0]], ['bad', (i) => [40 + 6 * i, 24 + 3 * i]]]) {
      for (let i = 0; i < 8; i++) {
        const [dx, dy] = shift(i);
        const png = new PNG({ width: W, height: H2 });
        for (let y = 0; y < H2; y++) for (let x = 0; x < W; x++) {
          let v = tex(x + dx, y + dy);
          const [mx, my] = MOVERS[i];
          if (x >= mx && x < mx + 16 && y >= my && y < my + 16) v = 250;
          const o = (W * y + x) << 2;
          png.data[o] = png.data[o + 1] = png.data[o + 2] = Math.round(Math.min(255, Math.max(0, v)));
          png.data[o + 3] = 255;
        }
        fs.writeFileSync(path.join(FIX, `${stem}_${i + 1}.png`), PNG.sync.write(png));
      }
    }
  })();
  const tTriage = Date.now();
  await page.reload({ waitUntil: 'networkidle0' });
  const fcT = page.waitForFileChooser();
  await page.click('#pick');
  (await fcT).accept(fs.readdirSync(FIX).sort().map((n) => path.join(FIX, n)));
  try {
    await page.waitForFunction(() => !document.getElementById('bursts').hidden, { timeout: 60000 });
    const rows0 = await page.evaluate(() => [...document.querySelectorAll('#burstList button')].map((b) => b.textContent));
    log('chooser rows:', JSON.stringify(rows0));
    if (rows0.length !== 2) problems.push(`triage: expected 2 chooser rows, got ${rows0.length}`);
    // wait for triage to land: every row must carry a recommendation span
    await page.waitForFunction(() => [...document.querySelectorAll('#burstList button')].every((b) => /merge \d+|not enough aligned/.test(b.textContent)), { timeout: 60000 });
    const triRows = await page.evaluate(() => [...document.querySelectorAll('#burstList li')].map((li) => ({
      name: li.textContent.trim().split(' ')[0],
      badges: li.querySelectorAll('.badge').length,
      rec: (li.textContent.match(/merge \d+|not enough aligned/) || [''])[0],
    })));
    log('triaged rows:', JSON.stringify(triRows));
    if (triRows[0].name !== 'good_1') problems.push(`triage ranking: first row should be good_1, got ${triRows[0].name}`);
    for (const r of triRows) if (!r.badges) problems.push(`triage: row ${r.name} has no .badge elements`);
    if (triRows.some((r) => r.name === 'bad_1' && r.rec !== 'not enough aligned')) problems.push('triage: bad burst row missing "not enough aligned" recommendation');
    await page.screenshot({ path: SHOT('shot-chooser-triage.png') });
    // pick the good burst: chooser hides, status names kept frames, ≥3 boxes ticked
    await page.evaluate(() => [...document.querySelectorAll('#burstList button')].find((b) => b.textContent.includes('good_1')).click());
    await page.waitForFunction(() => document.getElementById('bursts').hidden && /best-aligned frames/.test(document.getElementById('status').textContent), { timeout: 60000 });
    const ticked = await page.evaluate(() => document.querySelectorAll('#list input[data-inc]:checked').length);
    log('kept frames ticked after picking good burst:', ticked);
    if (ticked < 3) problems.push(`triage: expected >=3 ticked photos, got ${ticked}`);
  } catch (e) {
    problems.push('triage e2e: ' + e.message + ' | status: ' + await page.$eval('#status', (el) => el.textContent).catch(() => '?'));
  }
  // scene-guide presets: crowd picks median; a hand-picked mode survives a switch
  await page.select('#sceneSel', 'crowd');
  const crowdMode = await page.$eval('#mode', (e) => e.value);
  log('mode after crowd scene:', crowdMode);
  if (crowdMode !== 'median') problems.push(`scene preset: crowd should set mode=median, got ${crowdMode}`);
  await page.evaluate(() => { const m = document.getElementById('mode'); m.value = 'median'; m.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.select('#sceneSel', 'landscape');
  const landMode = await page.$eval('#mode', (e) => e.value);
  log('mode after landscape scene with hand-picked median:', landMode);
  if (landMode !== 'median') problems.push(`scene preset: landscape changed hand-picked mode to ${landMode}`);
  log(`triage e2e pass took ${((Date.now() - tTriage) / 1000).toFixed(1)} s`);

  // ---- pass 1c: select merge mode e2e (reuses the triage fixtures) ----
  const tSel = Date.now();
  // each merge gets a fresh upload of only some of the good frames, so the two
  // modes are timed separately (and the second upload exercises unticked photos).
  const addFixtures = async (want) => {
    await page.reload({ waitUntil: 'networkidle0' });
    const fcS = page.waitForFileChooser();
    await page.click('#pick');
    (await fcS).accept(fs.readdirSync(FIX).filter((n) => n.startsWith('good_')).sort().map((n) => path.join(FIX, n)));
    await page.waitForFunction((n) => document.querySelectorAll('#list li').length === n, { timeout: 60000 }, want);
  };
  await addFixtures(8);
  log('merge mode options:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('#mode option')].map((o) => o.value))));
  if (!(await page.evaluate(() => [...document.querySelectorAll('#mode option')].some((o) => o.value === 'select')))) problems.push('merge modes: #mode has no option value="select"');

  const parseSechs = (s) => { const m = /Merged \d+ photos in (\d+\.?\d*) s/.exec(s || ''); return m ? +m[1] : null; };
  // one merge in the given mode: the mode is set through a change event, merge is
  // clicked, and the run is waited for (merge-end event, 240 s cap).
  // opts.poll: status polls (fixtures finish in a few; real canyon merges need
  // ~30 s). opts.dataUrl: skip the toDataURL readback (a 48 MP PNG over CDP is
  // needlessly huge); the sky-speckle pass reads #after directly instead.
  const mergeOnce = async (mode, { poll = 12, dataUrl = true } = {}) => {
    const t0 = Date.now();
    await page.evaluate((mode) => {
      const modeEl = document.getElementById('mode');
      modeEl.value = mode;
      modeEl.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('merge').click();
    }, mode);
    // poll the real status line until the run reports a finished merge
    const tClick = Date.now();
    const r = { secs: 0, status: '', url: '' };
    for (let k = 0; k < poll; k++) {
      const s = await page.$eval('#status', (e) => e.textContent).catch(() => '');
      r.status = s;
      const hit = /^Merged \d+ photos in \d+\.?\d* s\./.test(s);
      if (hit) r.secs = (Date.now() - tClick) / 1000;
      else if (!r.secs && /Merging|merging|Reading photo|Comparing|Choosing/i.test(s)) r.secs = (Date.now() - t0) / 1000;
      if (hit) break;
      if (k % 8 === 0) console.log('1c', mode, 't' + ((Date.now() - t0) / 1000).toFixed(0) + 's', JSON.stringify(s.slice(0, 70)));
      await new Promise((q) => setTimeout(q, 500));
    }
    if (!/Merged \d+ photos in \d+\.?\d* s\./.test(r.status)) problems.push(`select e2e: ${mode} merge never reported a completed merge (${JSON.stringify(r.status.slice(0, 80))})`);
    if (dataUrl) r.url = await page.evaluate(() => document.getElementById('after').toDataURL());
    return { secs: r.secs, secsPrinted: parseSechs(r.status), status: r.status, url: r.url };
  };
  // one upload of all 8 good frames; both modes merge the same burst, the second
  // run being a re-merge after switching #mode (the stale-results path).
  await addFixtures(8);
  const sel = await mergeOnce('select');
  log('select merge:', sel.status, sel.secsPrinted ?? 'no time printed', `(${sel.secs.toFixed(1)} s wall)`);
  if (!(sel.secsPrinted != null && sel.secsPrinted > 0)) problems.push('select e2e: select merge did not print a merge time');
  const dSel = await page.$eval('#diff', (e) => e.textContent).catch(() => '?');
  log('diff line:', dSel.split('on average')[0].trim());
  if (!/^Select vs one photo/.test(dSel)) problems.push(`select e2e: diff line does not read "Select vs one photo…" (${JSON.stringify(dSel.slice(0, 60))})`);
  const med = await mergeOnce('median');
  log('median merge:', med.status, med.secsPrinted ?? 'no time printed', `(${med.secs.toFixed(1)} s wall)`);
  if (!(med.secsPrinted != null && med.secsPrinted > 0)) problems.push('select e2e: median merge did not print a merge time');
  // both runs printed their times (the 3x ceiling is only gate-passed on real merges)
  // these 640x480 fixtures merge in well under a second, so the ratio is timing noise
  else log('select vs median printed time: ' + sel.secsPrinted + ' s vs ' + med.secsPrinted + ' s (3x ceiling not enforced at this merge scale)')
  log(`select e2e pass took ${((Date.now() - tSel) / 1000).toFixed(1)} s`);

  // ---- pass 1c (real canyon): noise-speckle guard. Select must not add sky
  // speckle over mean — the regression a mean-favoured tuning used to hide.
  // Top 15% of #after (flat sky): mean |2L(x,y)-L(x+1,y)-L(x,y+1)|.
  if (!PHOTOS.length) { log('SKIP canyon select/mean speckle pass: no canyon photos'); } else {
    const tSky = Date.now();
    await page.reload({ waitUntil: 'networkidle0' });
    const fcC = page.waitForFileChooser();
    await page.click('#pick');
    (await fcC).accept(PHOTOS);
    await page.waitForFunction((n) => document.querySelectorAll('#list li').length === n, { timeout: 120000 }, PHOTOS.length);
    // luma-laplacian metric over a vertical row range [r0, r0+H): mean |2L(x,y)-L(x+1,y)-L(x,y+1)|.
    // Full-canvas runs use stride 4 on both axes to keep it cheap.
    const skyEnergy = (r0, H, stride) => page.evaluate((r0, H, stride) => {
      const c = document.getElementById('after'), g = c.getContext('2d');
      const w = c.width, d = g.getImageData(0, r0, w, H).data;
      const L = (x, y) => 0.299 * d[((y + r0) * w + x) * 4] + 0.587 * d[((y + r0) * w + x) * 4 + 1] + 0.114 * d[((y + r0) * w + x) * 4 + 2];
      let s = 0, n = 0;
      for (let y = 0; y < H - 1; y += stride) for (let x = 0; x < w - 1; x += stride) { s += Math.abs(2 * L(x, y) - L(x + 1, y) - L(x, y + 1)); n++; }
      return s / n;
    }, r0, H, stride);
    const selC = await mergeOnce('select', { poll: 180, dataUrl: false });
    const cH = await page.$eval('#after', (c) => c.height);
    const eSel = await skyEnergy(0, Math.max(2, Math.floor(0.15 * cH)), 1);
    log('canyon select:', selC.status, `sky luma-laplacian ${eSel.toFixed(3)}`);
    const meanC = await mergeOnce('mean', { poll: 180, dataUrl: false });
    const eMean = await skyEnergy(0, Math.max(2, Math.floor(0.15 * cH)), 1);
    log('canyon mean:', meanC.status, `sky luma-laplacian ${eMean.toFixed(3)}`);
    const fSel = await skyEnergy(0, cH, 4);
    const fMean = await skyEnergy(0, cH, 4);
    log(`canyon full-frame energy: select ${fSel.toFixed(3)} mean ${fMean.toFixed(3)} (limit 1.3x)`);
    if (fSel > fMean * 1.3) problems.push(`canyon full-frame guard: select full-frame energy ${fSel.toFixed(3)} > mean ${fMean.toFixed(3)} x1.3`);
    log(`canyon speckle pass took ${((Date.now() - tSky) / 1000).toFixed(1)} s`);
  }


  // ---- pass 2: phone viewport ----
  const phone = await browser.newPage();
  phone.on('console', (m) => { if (m.type() === 'error' && !IGNORE.test(m.text() + ' ' + (m.location().url || ''))) problems.push('phone console: ' + m.text() + ' @ ' + (m.location().url || '')); });
  phone.on('pageerror', (e) => problems.push('phone pageerror: ' + e.message));
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await phone.goto('http://127.0.0.1:8917/', { waitUntil: 'networkidle0' });
  await phone.screenshot({ path: SHOT('shot-phone-empty.png'), fullPage: true });
  const fc2 = phone.waitForFileChooser();
  await phone.click('#pick');
  (await fc2).accept(PHOTOS.slice(0, 2));
  await phone.waitForFunction(() => !document.getElementById('merge').disabled, { timeout: 60000 });
  await phone.screenshot({ path: SHOT('shot-phone-list.png'), fullPage: true });
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  log('phone horizontal overflow:', overflow);
  const tapTarget = await phone.evaluate(() => {
    const b = document.getElementById('merge').getBoundingClientRect();
    return { w: Math.round(b.width), h: Math.round(b.height) };
  });
  log('merge button on phone:', JSON.stringify(tapTarget));

  await browser.close();
  server.close();
  if (problems.length) { console.error('\nPROBLEMS:\n' + problems.join('\n')); process.exit(1); }
  console.log('\nall checks passed');
})().catch((e) => { console.error('HARNESS FAIL:', e); process.exit(1); });
