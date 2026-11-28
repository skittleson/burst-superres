const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENES, byId, guideHtml } = require('../src/frontend/scenes.js');

test('every scene has a label, tips and an expectation', () => {
  for (const s of SCENES) {
    assert.ok(s.id && s.label && s.pitch, s.id);
    assert.ok(s.tips.length >= 3 && s.tips.every((t) => t.length > 20), s.id + ' tips');
    assert.ok(s.expect.length > 20, s.id + ' expect');
  }
  assert.deepEqual(SCENES.map((s) => s.id), ['landscape', 'night', 'handheld', 'city', 'astro', 'crowd', 'events']);
});

test('byId finds scenes and returns null for unknown ids', () => {
  assert.equal(byId('night').label, 'Night');
  assert.equal(byId('nope'), null);
});

test('guideHtml renders the tips of a scene, empty for none', () => {
  const html = guideHtml('night');
  assert.equal((html.match(/<li>/g) || []).length, byId('night').tips.length);
  assert.match(html, /scene-expect/);
  assert.equal(guideHtml(''), '');
  assert.equal(guideHtml('nope'), '');
});

test('only the Night guide offers to shoot a burst', () => {
  assert.match(guideHtml('night'), /class="scene-shoot"/);
  assert.doesNotMatch(guideHtml('landscape'), /scene-shoot/);
  assert.doesNotMatch(guideHtml('handheld'), /scene-shoot/);
});

test('shoot buttons appear on night and events only', () => {
  for (const id of ['events', 'night']) {
    assert.equal((guideHtml(id).match(/<button class="scene-shoot"/g) || []).length, 1);
  }
  for (const id of ['landscape', 'handheld', 'city', 'astro', 'crowd']) {
    assert.doesNotMatch(guideHtml(id), /<button class="scene-shoot'/);
  }
});

test('every scene is well formed and names a valid merge method', () => {
  // sr-core's merge modes ('local' is a per-frame alignment mode, not a merge).
  const modes = ['mean', 'median', 'pairwise'];
  const ids = [];
  for (const s of SCENES) {
    assert.ok(s.id && s.label && s.pitch, s.id);
    assert.ok(s.tips.length >= 3 && s.tips.every((t) => t.length > 20), s.id + ' tips');
    assert.ok(s.expect.length > 20, s.id + ' expect');
    assert.ok(s.mode === null || modes.includes(s.mode), s.id + ' mode');
    ids.push(s.id);
  }
  assert.deepEqual([...ids], [...new Set(ids)]);
  assert.deepEqual(ids, ['landscape', 'night', 'handheld', 'city', 'astro', 'crowd', 'events']);
});
