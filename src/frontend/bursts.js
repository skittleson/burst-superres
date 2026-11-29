/* bursts.js: split a folder of photos into bursts. Page script and node
 * module, like sr-core.js.
 *
 * Names like 20231228_122526.JPG, 20231228_122526_2.JPG … share a base name
 * and are one burst, ordered by the number. Camera names like DSC01234.JPG
 * have no shared base, so neighbouring groups are joined when their capture
 * times (EXIF, seconds) are at most `gap` seconds apart.
 *
 * The triage helpers below are pure (no DOM, no state) so node tests can
 * exercise them; the page calls them through BURSTS too.
 */
function createBursts() {
  'use strict';
  const NAME = /^(.*?)(?:_(\d{1,3}))?\.(jpe?g|png|arw)$/i;
  const base = (p) => p.split(/[\\/]/).pop();

  // Evenly spaced 0-based indices into `total` photos, at most `samples` of
  // them: the first and the last are always sampled.
  function sampleTriageIdx(total, samples) {
    const n = Math.min(total, samples);
    return Array.from({ length: n }, (_, k) => Math.round(k * (total - 1) / (n - 1 || 1)));
  }

  // Order bursts for the chooser: triaged first, best first (usable frames
  // desc, then mean alignment error asc); untriaged ones last, in the order
  // they were given. Returns a sorted copy, `order` is not modified.
  function rankTriaged(order, triage) {
    const out = order.slice();
    out.sort((a, b) => {
      const ta = triage && triage[a], tb = triage && triage[b];
      if (!!ta !== !!tb) return ta ? -1 : 1;
      return ta ? (tb.usable - ta.usable || ta.meanErr - tb.meanErr) : 0;
    });
    return out;
  }

  // Which photos of one burst to keep after triage. `paths` is the ordered
  // photo list, `addedPaths` the photos this burst added (a subset of paths,
  // in the same order), `keptSet` the full paths the user kept, `minKeep` the
  // floor the merge pipeline needs. Returns a boolean array parallel to
  // `paths`: the reference (index 0) is always kept, `minKeep` frames are
  // kept, and everything else not in `keptSet` is unticked. Kept photos are
  // always kept but do not count towards the floor.
  function applyTriageKeep(paths, addedPaths, keptSet, minKeep = 3) {
    const index = new Map(paths.map((p, i) => [p, i]));
    const include = new Array(paths.length).fill(true);
    let ticked = 0;   // photos counted as kept so far; the reference is always one
    for (const path of addedPaths) {
      const i = index.get(path);
      if (i === undefined) continue;
      // the reference is the first photo, and the pipeline needs at least
      // `minKeep` frames; kept photos are never unticked
      if (keptSet.has(path)) continue;
      if (!include[i]) continue;
      if (i === 0) { ticked = 1; continue; }   // counted as kept before the loop runs
      if (ticked < minKeep) { ticked++; continue; }
      include[i] = false;
    }
    return include;
  }

  // Which merge method to recommend after alignment. `verdicts` is the array of
  // alignment details parallel to the photos, each { err, badFraction };
  // `refIndex` is the sharpest photo; `used` is a boolean array of which photos
  // the user (or the default selection) keeps. Returns a sentence urging Median
  // when a part of a photo moved out of place, else a Mean recommendation when
  // enough photos line up well, else null.
  function mergeAdvice(verdicts, refIndex, sel, goodPx = 0.3) {
    const taken = sel.map((v, i) => v ? i : -1).filter((k) => k >= 0);
    const masked = taken.filter((i) => i !== refIndex && verdicts[i].badFraction > 0.005).length;
    const softUsed = taken.filter((i) => i !== refIndex && verdicts[i].err > goodPx).length;
    if (masked >= 1 || softUsed >= 2) {
      return 'Something moved between shots. Median will drop the moving parts cleanly — switch the method to Median.';
    }
    if (taken.length >= 4) {
      return 'These line up well — Mean is your best choice.';
    }
    return null;
  }

  // files: [{ path, time }] (time in seconds or null). Returns [{ name, paths }].
  function groupBursts(files, { gap = 2 } = {}) {
    const byStem = new Map();
    for (const f of files) {
      const m = base(f.path).match(NAME);
      if (!m) continue;
      const stem = m[1], n = m[2] ? +m[2] : 1;
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push({ ...f, n });
    }
    const groups = [...byStem.entries()].map(([stem, list]) => {
      list.sort((a, b) => a.n - b.n);
      const times = list.map((f) => f.time).filter((t) => t != null);
      return { name: stem, items: list, first: times.length ? Math.min(...times) : null, last: times.length ? Math.max(...times) : null };
    }).sort((a, b) => (a.first ?? Infinity) - (b.first ?? Infinity) || (a.name < b.name ? -1 : 1));

    const out = [];
    for (const g of groups) {
      const prev = out[out.length - 1];
      if (prev && prev.last != null && g.first != null && g.first - prev.last <= gap) {
        prev.items.push(...g.items); prev.last = Math.max(prev.last, g.last);
      } else out.push({ ...g, items: [...g.items] });
    }
    return out.map((g) => ({ name: base(g.items[0].path).replace(/\.[^.]+$/, ''), paths: g.items.map((f) => f.path) }));
  }

  return { groupBursts, sampleTriageIdx, rankTriaged, applyTriageKeep, mergeAdvice };
}

if (typeof module === 'object' && module.exports) module.exports = createBursts();
