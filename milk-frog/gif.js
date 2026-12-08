// Minimal animated GIF89a encoder with a median-cut palette.

/** Build a <=256 colour palette from RGB bytes using median cut. Returns Uint8Array(256*3). */
export function buildPalette(rgb, maxColors = 256) {
  const unique = new Set();
  for (let i = 0; i < rgb.length && unique.size <= maxColors; i += 3) {
    unique.add((rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2]);
  }
  if (unique.size <= maxColors) {
    const exact = new Uint8Array(256 * 3);
    let i = 0;
    for (const color of unique) {
      exact[i++] = color >> 16;
      exact[i++] = color >> 8;
      exact[i++] = color;
    }
    return exact;
  }
  const count = rgb.length / 3;
  const idx = new Uint32Array(count);
  for (let i = 0; i < count; i++) idx[i] = i;

  const boxes = [{ start: 0, end: count }];
  const range = (box) => {
    let rmin = 255, gmin = 255, bmin = 255, rmax = 0, gmax = 0, bmax = 0;
    for (let k = box.start; k < box.end; k++) {
      const p = idx[k] * 3;
      const r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
      if (r < rmin) rmin = r; if (r > rmax) rmax = r;
      if (g < gmin) gmin = g; if (g > gmax) gmax = g;
      if (b < bmin) bmin = b; if (b > bmax) bmax = b;
    }
    const rr = rmax - rmin, gr = gmax - gmin, br = bmax - bmin;
    if (rr >= gr && rr >= br) return { ch: 0, size: rr };
    if (gr >= br) return { ch: 1, size: gr };
    return { ch: 2, size: br };
  };

  while (boxes.length < maxColors) {
    // split the box with the largest (range * population)
    let best = -1, bestScore = 0, bestCh = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.end - b.start < 2) continue;
      const { ch, size } = range(b);
      const score = size * (b.end - b.start);
      if (score > bestScore) { bestScore = score; best = i; bestCh = ch; }
    }
    if (best < 0) break;
    const box = boxes[best];
    const sub = Array.from(idx.subarray(box.start, box.end));
    sub.sort((a, b) => rgb[a * 3 + bestCh] - rgb[b * 3 + bestCh]);
    idx.set(sub, box.start);
    const mid = (box.start + box.end) >> 1;
    boxes.splice(best, 1, { start: box.start, end: mid }, { start: mid, end: box.end });
  }

  const palette = new Uint8Array(256 * 3);
  boxes.forEach((box, i) => {
    let r = 0, g = 0, b = 0;
    for (let k = box.start; k < box.end; k++) {
      const p = idx[k] * 3;
      r += rgb[p]; g += rgb[p + 1]; b += rgb[p + 2];
    }
    const c = box.end - box.start;
    palette[i * 3] = Math.round(r / c);
    palette[i * 3 + 1] = Math.round(g / c);
    palette[i * 3 + 2] = Math.round(b / c);
  });
  return palette;
}

/** Maps each source colour to the nearest palette index. */
class PaletteMapper {
  constructor(palette) {
    this.palette = palette;
    this.cache = new Map();
  }
  index(r, g, b) {
    const key = (r << 16) | (g << 8) | b;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const p = this.palette;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < 256; i++) {
      const dr = p[i * 3] - r, dg = p[i * 3 + 1] - g, db = p[i * 3 + 2] - b;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) { bestD = d; best = i; }
    }
    this.cache.set(key, best);
    return best;
  }
}

class ByteWriter {
  constructor() {
    this.buf = new Uint8Array(1 << 20);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  byte(b) { this.ensure(1); this.buf[this.len++] = b; }
  u16(v) { this.byte(v & 0xff); this.byte((v >> 8) & 0xff); }
  bytes(arr) { this.ensure(arr.length); this.buf.set(arr, this.len); this.len += arr.length; }
  str(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
  result() { return this.buf.slice(0, this.len); }
}

function lzwEncode(w, indices, minCodeSize) {
  w.byte(minCodeSize);
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  const dict = new Map();

  const block = new Uint8Array(255);
  let blockLen = 0;
  let bitBuf = 0;
  let bitCount = 0;
  const flushBlock = () => {
    if (blockLen === 0) return;
    w.byte(blockLen);
    w.bytes(block.subarray(0, blockLen));
    blockLen = 0;
  };
  const emit = (code) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      block[blockLen++] = bitBuf & 0xff;
      if (blockLen === 255) flushBlock();
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  emit(clearCode);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    if (nextCode < 4096) {
      dict.set(key, nextCode++);
      if (nextCode > 1 << codeSize && codeSize < 12) codeSize++;
    } else {
      emit(clearCode);
      dict.clear();
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoiCode);
  if (bitCount > 0) {
    block[blockLen++] = bitBuf & 0xff;
    if (blockLen === 255) flushBlock();
  }
  flushBlock();
  w.byte(0); // block terminator
}

export class GifEncoder {
  /**
   * @param {number} width
   * @param {number} height
   * @param {Uint8Array} palette 256*3 RGB
   */
  constructor(width, height, palette) {
    this.width = width;
    this.height = height;
    this.mapper = new PaletteMapper(palette);
    this.indexBuf = new Uint8Array(width * height);
    const w = (this.w = new ByteWriter());
    w.str('GIF89a');
    w.u16(width);
    w.u16(height);
    w.byte(0xf7); // global colour table, 8 bits/channel, 256 entries
    w.byte(0); // background colour index
    w.byte(0); // pixel aspect
    w.bytes(palette);
    // NETSCAPE2.0 extension: loop forever
    w.byte(0x21); w.byte(0xff); w.byte(11);
    w.str('NETSCAPE2.0');
    w.byte(3); w.byte(1); w.u16(0); w.byte(0);
  }

  get size() {
    return this.w.len;
  }

  /** @param {Uint8Array} rgba top-down RGBA, width*height*4 */
  addFrame(rgba, delayCs) {
    const { w, mapper, indexBuf } = this;
    for (let i = 0, p = 0; i < indexBuf.length; i++, p += 4) {
      indexBuf[i] = mapper.index(rgba[p], rgba[p + 1], rgba[p + 2]);
    }
    // graphic control extension
    w.byte(0x21); w.byte(0xf9); w.byte(4);
    w.byte(0); // no disposal / transparency
    w.u16(delayCs);
    w.byte(0); w.byte(0);
    // image descriptor
    w.byte(0x2c);
    w.u16(0); w.u16(0);
    w.u16(this.width); w.u16(this.height);
    w.byte(0);
    lzwEncode(w, indexBuf, 8);
  }

  finish() {
    this.w.byte(0x3b);
    return this.w.result();
  }
}
