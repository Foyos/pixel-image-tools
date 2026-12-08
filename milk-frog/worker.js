// Web worker that computes the pixel assignment (port of calculate/mod.rs).
//
// Input:  source/target images at sidelen x sidelen (RGB bytes) plus per-pixel
//         weights for the target (how much colour accuracy matters there).
// Output: assignments[targetIdx] = sourceIdx, a permutation of the source pixels
//         that makes the source look like the target while keeping pixels
//         reasonably close to where they started.
//
// Messages out: {type:'progress', value}, {type:'done', assignments},
//               {type:'error', message}

// Cost of putting a pixel of colour (ar,ag,ab) from (ax,ay) at (bx,by) of colour (br,bg,bb).
// Values stay well below 2^53 so plain doubles are exact.
function heuristic(ax, ay, bx, by, ar, ag, ab, br, bg, bb, colorWeight, spatialWeight) {
  const dx = ax - bx;
  const dy = ay - by;
  const s = (dx * dx + dy * dy) * spatialWeight;
  const cr = ar - br;
  const cg = ag - bg;
  const cb = ab - bb;
  return (cr * cr + cg * cg + cb * cb) * colorWeight + s * s;
}

// xorshift32: small fast deterministic PRNG.
function makeRng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

const SWAPS_PER_GENERATION_PER_PIXEL = 72;

// "fast algorithm": random local swaps that shrink in range over time.
function processGenetic({ sidelen, source, target, weights, proximity }) {
  const n = sidelen * sidelen;
  // pix[pos] = source index currently placed at pos; h[pos] = its current cost.
  const pix = new Int32Array(n);
  const h = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    pix[i] = i;
    const x = i % sidelen;
    const y = (i / sidelen) | 0;
    h[i] = heuristic(
      x, y, x, y,
      source[i * 3], source[i * 3 + 1], source[i * 3 + 2],
      target[i * 3], target[i * 3 + 1], target[i * 3 + 2],
      weights[i], proximity,
    );
  }

  const xs = new Uint16Array(n);
  const ys = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = i % sidelen;
    ys[i] = Math.floor(i / sidelen);
  }
  const rand = makeRng(12345);
  const swapsPerGeneration = SWAPS_PER_GENERATION_PER_PIXEL * n;
  let maxDist = sidelen;

  for (let pass = 0; ; pass++) {
    let swapsMade = 0;
    const range = maxDist * 2 + 1;
    for (let it = 0; it < swapsPerGeneration; it++) {
      const apos = (rand() * n) | 0;
      const ax = xs[apos];
      const ay = ys[apos];
      let bx = ax + ((rand() * range) | 0) - maxDist;
      let by = ay + ((rand() * range) | 0) - maxDist;
      bx = bx < 0 ? 0 : bx >= sidelen ? sidelen - 1 : bx;
      by = by < 0 ? 0 : by >= sidelen ? sidelen - 1 : by;
      const bpos = by * sidelen + bx;

      const sa = pix[apos];
      const sb = pix[bpos];
      // The colour terms are nonnegative. Reject only swaps that cannot improve.
      const dx = xs[sa] - bx, dy = ys[sa] - by;
      const spatial = (dx * dx + dy * dy) * proximity;
      if (spatial * spatial >= h[apos] + h[bpos]) continue;
      const sa3 = sa * 3;
      const sb3 = sb * 3;
      const ta3 = apos * 3;
      const tb3 = bpos * 3;

      // cost of a's pixel at b, and b's pixel at a
      const aOnB = heuristic(
        xs[sa], ys[sa], bx, by,
        source[sa3], source[sa3 + 1], source[sa3 + 2],
        target[tb3], target[tb3 + 1], target[tb3 + 2],
        weights[bpos], proximity,
      );
      const bOnA = heuristic(
        xs[sb], ys[sb], ax, ay,
        source[sb3], source[sb3 + 1], source[sb3 + 2],
        target[ta3], target[ta3 + 1], target[ta3 + 2],
        weights[apos], proximity,
      );

      if (h[apos] - bOnA + (h[bpos] - aOnB) > 0) {
        pix[apos] = sb;
        pix[bpos] = sa;
        h[apos] = bOnA;
        h[bpos] = aOnB;
        swapsMade++;
      }
    }

    if ((maxDist < 4 && swapsMade < 10) || pass >= 90) {
      postMessage({ type: 'done', assignments: pix }, [pix.buffer]);
      return;
    }

    postMessage({ type: 'progress', value: 1 - maxDist / sidelen });
    maxDist = Math.max(2, Math.trunc(maxDist * 0.99));
  }
}

self.onmessage = ({data}) => {
  try {
    processGenetic(data);
  } catch (error) {
    postMessage({type: 'error', message: String(error)});
  }
};
