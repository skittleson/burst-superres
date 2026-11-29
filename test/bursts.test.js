const test = require('node:test');
const assert = require('node:assert/strict');
const BURSTS = require('../src/frontend/bursts.js');
const { groupBursts, sampleTriageIdx, rankTriaged, applyTriageKeep, mergeAdvice } = BURSTS;

test('suffix-numbered files form one burst, in number order', () => {
  const files = ['a/20231228_122526_10.JPG', 'a/20231228_122526.JPG', 'a/20231228_122526_2.JPG', 'a/20231228_122600.JPG']
    .map((path) => ({ path, time: null }));
  const g = groupBursts(files);
  assert.equal(g.length, 2);
  assert.deepEqual(g.find((x) => x.paths.length === 3).paths, ['a/20231228_122526.JPG', 'a/20231228_122526_2.JPG', 'a/20231228_122526_10.JPG']);
});

test('camera-numbered files join by capture time (2 s gap)', () => {
  const t0 = 1700000000;
  const files = [['DSC01697.JPG', t0], ['DSC01698.JPG', t0 + 1], ['DSC01699.JPG', t0 + 2], ['DSC01700.JPG', t0 + 30], ['DSC01701.JPG', t0 + 31], ['IMG.png', null]]
    .map(([path, time]) => ({ path, time }));
  const g = groupBursts(files);
  assert.deepEqual(g.map((x) => x.paths.length), [3, 2, 1]);
  assert.equal(g[0].name, 'DSC01697');
});

test('non-image names are ignored', () => {
  assert.deepEqual(groupBursts([{ path: 'notes.txt', time: null }]), []);
});

test('sampleTriageIdx samples evenly, at most `samples` of total', () => {
  assert.deepEqual(sampleTriageIdx(3, 3), [0, 1, 2]);
  assert.deepEqual(sampleTriageIdx(3, 1), [0]);
  assert.deepEqual(sampleTriageIdx(9, 5), [0, 2, 4, 6, 8]);
  assert.deepEqual(sampleTriageIdx(20, 8), [0, 3, 5, 8, 11, 14, 16, 19]);
});

test('sampleTriageIdx never asks for a missing photo', () => {
  for (const total of [1, 2, 5]) for (const n of [0, 1, total, total + 3, 100]) {
    const idx = sampleTriageIdx(total, n);
    assert.equal(idx.length, Math.min(total, n));
    assert.ok(idx.every((k) => k >= 0 && k < total), `${total} ${n}`);
    if (idx.length > 1) assert.ok(idx[0] === 0 && idx[idx.length - 1] === total - 1, `${total} ${n}`);
  }
});

test('rankTriaged puts the best triaged burst first, untriaged last', () => {
  const triage = {
    0: { usable: 2, meanErr: 0.5 },
    1: null,
    2: { usable: 5, meanErr: 0.9 },
    3: null,
    4: { usable: 5, meanErr: 0.2 },
  };
  // 4 and 2 both have 5 usable frames, so 4 (meanErr 0.2) ranks ahead of 2 (0.9)
  assert.deepEqual(rankTriaged([0, 1, 2, 3, 4], triage), [4, 2, 0, 1, 3]);
  assert.deepEqual(rankTriaged([0, 1, 2, 3, 4], null), [0, 1, 2, 3, 4]);
});

test('rankTriaged does not modify its input order', () => {
  const order = [0, 2, 1];
  rankTriaged(order, { 0: { usable: 9, meanErr: 1 }, 2: { usable: 1, meanErr: 0 }, 1: null });
  assert.deepEqual(order, [0, 2, 1]);
});

test('applyTriageKeep unticks bad frames, keeps a floor of three and the reference', () => {
  const paths = ['a/01.jpg', 'a/02.jpg', 'a/03.jpg', 'a/04.jpg', 'a/05.jpg', 'a/06.jpg', 'a/07.jpg'];
  const keptSet = new Set(['a/03.jpg']);
  // 01, 02, 03 (kept by the user) and 04 reach the floor of three; 05, 06 drop, 07 is kept
  assert.deepEqual(applyTriageKeep(paths, paths.slice(0, 6), keptSet, 3), [true, true, true, true, false, false, true]);
});

test('applyTriageKeep keeps three frames and drops the rest', () => {
  const paths = ['a/01.jpg', 'a/02.jpg', 'a/03.jpg', 'a/04.jpg', 'a/05.jpg'];
  assert.deepEqual(applyTriageKeep(paths, paths, new Set(), 3), [true, true, true, false, false]);
});

test('applyTriageKeep protects what the user keeps', () => {
  const paths = ['a/01.jpg', 'a/02.jpg', 'a/03.jpg', 'a/04.jpg', 'a/05.jpg'];
  const keptSet = new Set(['a/02.jpg', 'a/04.jpg']);
  // kept photos count towards the floor, so nothing else drops
  assert.deepEqual(applyTriageKeep(paths, paths, keptSet, 3), [true, true, true, true, true]);
});

test('applyTriageKeep works on a truncated burst (only the first 8 photos are decoded)', () => {
  const paths = Array.from({ length: 20 }, (_, i) => `a/${String(i + 1).padStart(2, '0')}.jpg`);
  const keptSet = new Set(['a/13.jpg']);
  const keep = applyTriageKeep(paths, paths.slice(0, 8), keptSet, 3);
  assert.equal(keep.filter(Boolean).length, 15);
  assert.ok(keep[0] && keep[1] && keep[2] && !keep[3] && keep.slice(8).every(Boolean) && keep[12]);
});

test('mergeAdvice recommends Median when a small moving part (1% of a frame) is masked', () => {
  const verdicts = [
    { err: 0.1, badFraction: 0 },
    { err: 0.1, badFraction: 0.01 },
    { err: 0.1, badFraction: 0 },
  ];
  assert.match(mergeAdvice(verdicts, 0, [true, true, true]), /Median/);
});

test('mergeAdvice recommends Mean when four clean photos line up', () => {
  const verdicts = Array.from({ length: 4 }, (_, i) => ({ err: 0, badFraction: 0 }));
  assert.match(mergeAdvice(verdicts, 0, verdicts.map(() => true)), /Mean/);
});

test('mergeAdvice returns null when only one soft frame is used (softUsed needs two)', () => {
  const verdicts = [
    { err: 0.1, badFraction: 0 },
    { err: 1, badFraction: 0 },
    { err: 0.1, badFraction: 0 },
  ];
  assert.equal(mergeAdvice(verdicts, 0, verdicts.map(() => true)), null);
});

test('mergeAdvice returns null when only two photos are used', () => {
  const verdicts = [{ err: 0, badFraction: 0 }, { err: 0, badFraction: 0 }];
  assert.equal(mergeAdvice(verdicts, 0, [true, true]), null);
});
