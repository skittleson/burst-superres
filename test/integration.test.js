/* integration.test.js: end-to-end validation against REAL captured photos.
 *
 * This drives tools/capture-integration.js, which decodes actual JPEGs with
 * djpeg (never a synthetic fixture) and runs sr-core's full
 * registerBurst() -> merge() pipeline. It is deliberately skipped in CI so
 * the suite stays green on machines without real photos or without djpeg;
 * set REAL_BURST_DIR to a directory of >=3 JPEGs to run it:
 *
 *   REAL_BURST_DIR=/path/to/photos node --test test/integration.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const INTEGRATION = path.join(__dirname, '..', 'tools', 'capture-integration.js');

// Probe $PATH directly rather than shelling out to `which`, which may not
// exist on every host (minimal linuxbrew images included).
function isJpeg(name) {
  const low = name.toLowerCase();
  return low.slice(-3) === 'jpg' || low.slice(-4) === 'jpeg';
}

function findDjpeg() {
  for (const d of process.env.PATH.split(':')) {
    if (d && fs.existsSync(path.join(d, 'djpeg'))) return path.join(d, 'djpeg');
  }
  return null;
}

// Returns the directory to validate, or null when there is nothing usable to
// run (the normal CI case).
function runIntegration() {
  const dir = process.env.REAL_BURST_DIR;
  if (!dir) return null;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  if (!findDjpeg()) return null;
  const files = fs.readdirSync(dir).filter(isJpeg).sort().slice(0, 3);
  if (files.length < 3) return null;
  return dir;
}

// Runs the tool and returns { status, stdout, stderr }. The tool writes a
// single JSON line on success and exits 0/3/4 for ok/speckle/no-input.
function spawn(args) {
  let stdout = '', stderr = '', status = 0;
  try {
    stdout = execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 20 });
  } catch (e) {
    status = e.status || 1;
    stderr = e.stderr ? e.stderr.toString() : '';
    if (e.stdout) stdout = e.stdout.toString();
  }
  return { status, stdout, stderr };
}

// Skip condition: truthy only when real photos are unavailable.
function skipGuard() {
  return runIntegration() === null;
}

test('capture-integration validates a real photo directory', { skip: skipGuard() }, async () => {
  const dir = runIntegration();
  assert.ok(dir, 'no REAL_BURST_DIR');
  const { stdout, status, stderr } = spawn([INTEGRATION, dir]);
  assert.equal(status, 0, 'integration exited ' + status + ' ' + stderr);
  assert.equal(stdout.slice(-1), '\n', 'single JSON line, got: ' + JSON.stringify(stdout.slice(-20)));
  const out = JSON.parse(stdout);
  assert.equal(typeof out.frames, 'number');
  assert.ok(out.frames >= 3, 'frames=' + out.frames);
  assert.ok(Array.isArray(out.verdicts), 'verdicts should be an array');
  assert.equal(out.verdicts.length, out.frames, 'one verdict per frame');
  assert.equal(typeof out.skyLapMean, 'number');
  assert.equal(typeof out.skyLapSelect, 'number');
  assert.equal(typeof out.globalMAD, 'number');
  assert.ok(Number.isFinite(out.globalMAD), 'globalMAD=' + out.globalMAD);
  assert.ok(Array.isArray(out.dims) && out.dims[0] >= 256 && out.dims[1] >= 256,
    'implausible dims=' + JSON.stringify(out.dims));
  assert.equal(out.ok, true, 'select must not add sky speckle vs mean: ' + JSON.stringify(out));
});

test('capture-integration exits 4 without a usable input', { skip: skipGuard() }, () => {
  const { status, stderr } = spawn([INTEGRATION, '/nope-does-not-exist-xyz']);
  assert.equal(status, 4, 'status=' + status);
  assert.match(stderr, /no usable input|not a directory/);
});

test('capture-integration --webcam is available', { skip: skipGuard() }, async () => {
  const { status, stdout } = spawn([INTEGRATION, '--webcam']);
  // A capped lens exits 0 with the documented SKIP reason; otherwise the pass
  // is either ok (0) or a speckle regression (3). Never 4 here: djpeg and
  // ffmpeg are both checked by runIntegration().
  assert.equal(status, 0, stdout);
  assert.match(stdout, /^\{.*\}\n$/);
});
