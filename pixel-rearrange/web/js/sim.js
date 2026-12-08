// Port of morph_sim.rs: each source pixel is a "cell" that flies from its
// source position to its assigned destination, with boid-like neighbour
// forces (separation, cohesion, velocity alignment) and wall forces.

const PERSONAL_SPACE = 0.95;
const MAX_VELOCITY = 6.0;
const ALIGNMENT_FACTOR = 0.8;
const IMAGE_DST_FORCE = 0.13;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const factorCurve = (x) => Math.min(x * x * x, 1000);

export class Sim {
  /**
   * @param {string} name
   * @param {number} n number of cells (must be a perfect square)
   */
  constructor(name, n) {
    this.name = name;
    this.n = n;
    this.reversed = false;
    this.srcx = new Float32Array(n);
    this.srcy = new Float32Array(n);
    this.dstx = new Float32Array(n);
    this.dsty = new Float32Array(n);
    this.velx = new Float32Array(n);
    this.vely = new Float32Array(n);
    this.accx = new Float32Array(n);
    this.accy = new Float32Array(n);
    this.dstForce = new Float32Array(n);
    this.age = new Uint32Array(n);
    // Spatial hash scratch buffers (counting sort into grid buckets).
    this.bucketStart = new Int32Array(n + 1);
    this.bucketFill = new Int32Array(n);
    this.bucketItems = new Int32Array(n);
    this.cellOf = new Int32Array(n);
  }

  setAssignments(assignments, sidelen) {
    const width = Math.round(Math.sqrt(this.n));
    const ps = sidelen / width;
    for (let dst = 0; dst < assignments.length; dst++) {
      const src = assignments[dst];
      this.srcx[src] = ((src % width) + 0.5) * ps;
      this.srcy[src] = (Math.floor(src / width) + 0.5) * ps;
      this.dstx[src] = ((dst % width) + 0.5) * ps;
      this.dsty[src] = (Math.floor(dst / width) + 0.5) * ps;
      this.velx[src] = 0;
      this.vely[src] = 0;
      this.accx[src] = 0;
      this.accy[src] = 0;
      // dst_force and age are preserved, like the original.
    }
  }

  switch() {
    for (let i = 0; i < this.n; i++) {
      let t = this.srcx[i];
      this.srcx[i] = this.dstx[i];
      this.dstx[i] = t;
      t = this.srcy[i];
      this.srcy[i] = this.dsty[i];
      this.dsty[i] = t;
      this.age[i] = 0;
    }
    this.reversed = !this.reversed;
  }

  /** Reset positions so the animation plays (forwards or in reverse) from the start. */
  preparePlay(positions, reverse) {
    if (this.reversed === reverse) {
      for (let i = 0; i < this.n; i++) {
        positions[i * 2] = this.srcx[i];
        positions[i * 2 + 1] = this.srcy[i];
        this.age[i] = 0;
      }
    } else {
      for (let i = 0; i < this.n; i++) {
        positions[i * 2] = this.dstx[i];
        positions[i * 2 + 1] = this.dsty[i];
      }
      this.switch();
    }
    this.velx.fill(0);
    this.vely.fill(0);
    this.accx.fill(0);
    this.accy.fill(0);
  }

  /** Advance one 1/60s step. positions is an interleaved [x0,y0,x1,y1,...] array. */
  update(positions, sidelen) {
    const n = this.n;
    const gs = Math.round(Math.sqrt(n));
    const ps = sidelen / gs;
    const { srcx, srcy, dstx, dsty, velx, vely, accx, accy, dstForce, age } = this;
    const { bucketStart, bucketFill, bucketItems, cellOf } = this;

    // Bucket every cell into the grid square it currently sits in.
    bucketStart.fill(0);
    for (let i = 0; i < n; i++) {
      const gx = clamp(Math.floor(positions[i * 2] / ps), 0, gs - 1);
      const gy = clamp(Math.floor(positions[i * 2 + 1] / ps), 0, gs - 1);
      const c = gy * gs + gx;
      cellOf[i] = c;
      bucketStart[c + 1]++;
    }
    for (let c = 0; c < n; c++) bucketStart[c + 1] += bucketStart[c];
    bucketFill.set(bucketStart.subarray(0, n));
    for (let i = 0; i < n; i++) bucketItems[bucketFill[cellOf[i]]++] = i;

    // Wall and destination forces.
    const wallSpace = ps * PERSONAL_SPACE * 0.5;
    for (let i = 0; i < n; i++) {
      const px = positions[i * 2];
      const py = positions[i * 2 + 1];
      let ax = accx[i];
      let ay = accy[i];

      if (px < wallSpace) ax += (wallSpace - px) / wallSpace;
      else if (px > sidelen - wallSpace) ax -= (px - (sidelen - wallSpace)) / wallSpace;
      if (py < wallSpace) ay += (wallSpace - py) / wallSpace;
      else if (py > sidelen - wallSpace) ay -= (py - (sidelen - wallSpace)) / wallSpace;

      const elapsed = age[i] / 60;
      const f = dstForce[i] === 0 ? 0.1 : factorCurve(elapsed * dstForce[i]);
      const dx = dstx[i] - px;
      const dy = dsty[i] - py;
      const dist = Math.sqrt(dx * dx + dy * dy);
      ax += (dx * dist * f) / sidelen;
      ay += (dy * dist * f) / sidelen;

      accx[i] = ax;
      accy[i] = ay;
    }

    // Neighbour forces: separation, attraction and velocity alignment.
    const space = ps * PERSONAL_SPACE;
    for (let i = 0; i < n; i++) {
      const px = positions[i * 2];
      const py = positions[i * 2 + 1];
      const col = Math.max(0, Math.trunc(px / ps));
      const row = Math.max(0, Math.trunc(py / ps));
      let ax = 0;
      let ay = 0;
      let avx = 0;
      let avy = 0;
      let count = 0;

      for (let dyy = 0; dyy <= 2; dyy++) {
        const r = row + dyy;
        if (r === 0 || r >= gs) continue;
        for (let dxx = 0; dxx <= 2; dxx++) {
          const c = col + dxx;
          if (c === 0 || c >= gs) continue;
          const b = (r - 1) * gs + (c - 1);
          for (let k = bucketStart[b], end = bucketStart[b + 1]; k < end; k++) {
            const o = bucketItems[k];
            if (o === i) continue;
            const ox = positions[o * 2];
            const oy = positions[o * 2 + 1];
            const dx = ox - px;
            const dy = oy - py;
            const dist = Math.sqrt(dx * dx + dy * dy);

            let weight;
            if (dist < 1.1920929e-7) {
              // Exactly on top of each other: nudge in a pseudo-random direction.
              const h = Math.sin(px * 12.9898 + py * 78.233 + o) * 43758.5453;
              const r1 = h - Math.floor(h);
              const h2 = Math.sin(px * 39.3468 + py * 11.135 + i) * 24634.6345;
              const r2 = h2 - Math.floor(h2);
              ax += (r1 - 0.5) * 0.1;
              ay += (r2 - 0.5) * 0.1;
              continue;
            }
            weight = ((1 / dist) * (space - dist)) / space;
            if (dist < space) {
              ax -= dx * weight;
              ay -= dy * weight;
            }
            if (weight < 0) weight = 0;

            // Same-stroke attraction (every cell shares stroke 0 in image mode).
            ax += dx * weight * 0.8;
            ay += dy * weight * 0.8;

            avx += velx[o] * weight;
            avy += vely[o] * weight;
            count += weight;
          }
        }
      }

      if (count > 0) {
        ax += (avx / count - velx[i]) * ALIGNMENT_FACTOR;
        ay += (avy / count - vely[i]) * ALIGNMENT_FACTOR;
      }
      accx[i] += ax;
      accy[i] += ay;
    }

    // Integrate.
    for (let i = 0; i < n; i++) {
      let vx = (velx[i] + accx[i]) * 0.97;
      let vy = (vely[i] + accy[i]) * 0.97;
      velx[i] = vx;
      vely[i] = vy;
      accx[i] = 0;
      accy[i] = 0;
      positions[i * 2] += clamp(vx, -MAX_VELOCITY, MAX_VELOCITY);
      positions[i * 2 + 1] += clamp(vy, -MAX_VELOCITY, MAX_VELOCITY);
      age[i]++;
    }
  }
}

/**
 * Build a sim from a preset ({name, width, sourceImg: RGB bytes, assignments}).
 * Returns { sim, positions, colors } where positions are in [0, sidelen] space.
 */
export function initImage(sidelen, preset) {
  const w = preset.width;
  const n = w * w;
  const ps = sidelen / w;
  const positions = new Float32Array(n * 2);
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      positions[i * 2] = (x + 0.5) * ps;
      positions[i * 2 + 1] = (y + 0.5) * ps;
    }
  }
  const sim = new Sim(preset.name, n);
  sim.setAssignments(preset.assignments, sidelen);
  sim.dstForce.fill(IMAGE_DST_FORCE);
  return { sim, positions, colors: preset.sourceImg };
}
