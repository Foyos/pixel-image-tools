// Web worker that computes the pixel assignment (port of calculate/mod.rs).
//
// Input:  source/target images at sidelen x sidelen (RGB bytes) plus per-pixel
//         weights for the target (how much colour accuracy matters there).
// Output: assignments[targetIdx] = sourceIdx, a permutation of the source pixels
//         that makes the source look like the target while keeping pixels
//         reasonably close to where they started.
//
// Messages out: {type:'progress', value}, {type:'preview', data}, {type:'done', assignments},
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

function makePreview(src, assignments) {
  const out = new Uint8Array(assignments.length * 3);
  for (let t = 0; t < assignments.length; t++) {
    const s = assignments[t] * 3;
    out[t * 3] = src[s];
    out[t * 3 + 1] = src[s + 1];
    out[t * 3 + 2] = src[s + 2];
  }
  return out;
}

function sendPreview(src, assignments) {
  const data = makePreview(src, assignments);
  postMessage({ type: 'preview', data }, [data.buffer]);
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

const SWAPS_PER_GENERATION_PER_PIXEL = 128;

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

  for (;;) {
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

    if (maxDist < 4 && swapsMade < 10) {
      postMessage({ type: 'done', assignments: pix }, [pix.buffer]);
      return;
    }
    sendPreview(source, pix);
    postMessage({ type: 'progress', value: 1 - maxDist / sidelen });
    maxDist = Math.max(2, Math.trunc(maxDist * 0.99));
  }
}

// "optimal algorithm": Kuhn-Munkres (Hungarian) on the full cost matrix, as in
// pathfinding::kuhn_munkres. O(n^3): extremely slow above ~64x64.
function processOptimal({ sidelen, source, target, weights, proximity }) {
  const n = sidelen * sidelen;
  const tx = new Int32Array(n);
  const ty = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    tx[i] = i % sidelen;
    ty[i] = (i / sidelen) | 0;
  }
  // weight(row=target, col=source) = -cost; we maximise.
  const at = (row, col) => {
    const r3 = row * 3;
    const c3 = col * 3;
    return -heuristic(
      tx[row], ty[row], tx[col], ty[col],
      target[r3], target[r3 + 1], target[r3 + 2],
      source[c3], source[c3 + 1], source[c3 + 2],
      weights[row], proximity,
    );
  };

  const xy = new Int32Array(n).fill(-1);
  const yx = new Int32Array(n).fill(-1);
  const lx = new Float64Array(n);
  const ly = new Float64Array(n);
  for (let row = 0; row < n; row++) {
    let m = -Infinity;
    for (let col = 0; col < n; col++) {
      const w = at(row, col);
      if (w > m) m = w;
    }
    lx[row] = m;
  }

  const sList = new Int32Array(n);
  const inS = new Uint8Array(n);
  const alternating = new Int32Array(n);
  const slack = new Float64Array(n);
  const slackx = new Int32Array(n);

  for (let root = 0; root < n; root++) {
    alternating.fill(-1);
    inS.fill(0);
    let sLen = 0;
    sList[sLen++] = root;
    inS[root] = 1;
    for (let y = 0; y < n; y++) {
      slack[y] = lx[root] + ly[y] - at(root, y);
      slackx[y] = root;
    }

    let y;
    for (;;) {
      let delta = Infinity;
      let x = 0;
      y = 0;
      for (let yy = 0; yy < n; yy++) {
        if (alternating[yy] === -1 && slack[yy] < delta) {
          delta = slack[yy];
          x = slackx[yy];
          y = yy;
        }
      }
      if (delta > 0) {
        for (let k = 0; k < sLen; k++) lx[sList[k]] -= delta;
        for (let yy = 0; yy < n; yy++) {
          if (alternating[yy] !== -1) ly[yy] += delta;
          else slack[yy] -= delta;
        }
      }
      alternating[y] = x;
      if (yx[y] === -1) break; // augmenting path found
      const x2 = yx[y];
      if (!inS[x2]) {
        inS[x2] = 1;
        sList[sLen++] = x2;
      }
      for (let yy = 0; yy < n; yy++) {
        if (alternating[yy] === -1) {
          const alt = lx[x2] + ly[yy] - at(x2, yy);
          if (slack[yy] > alt) {
            slack[yy] = alt;
            slackx[yy] = x2;
          }
        }
      }
    }

    // Flip edges along the augmenting path.
    while (y !== -1) {
      const x = alternating[y];
      const prec = xy[x];
      yx[y] = x;
      xy[x] = y;
      y = prec;
    }

    if (root % 100 === 0) {
      postMessage({ type: 'progress', value: root / n });
      const partial = new Int32Array(n);
      for (let i = 0; i < n; i++) partial[i] = xy[i] === -1 ? 0 : xy[i];
      sendPreview(source, partial);
    }
  }

  postMessage({ type: 'done', assignments: xy }, [xy.buffer]);
}

onmessage = (e) => {
  try {
    const job = e.data;
    if (job.algorithm === 'optimal') processOptimal(job);
    else processGenetic(job);
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
};
