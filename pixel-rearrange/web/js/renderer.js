// WebGL2 port of the wgpu pipeline: every cell is a Voronoi seed, rendered with
// the jump flood algorithm (JFA) so each output pixel takes the colour of its
// nearest seed.
//
// Passes per frame:
//   1. clear the id texture to INVALID
//   2. splat each seed's id as a 1px point at its position
//   3. log2(size) JFA passes, ping-ponging between two id textures
//   4. shade: look up each pixel's seed colour

const TEX_WIDTH = 1024; // seed data is packed into rows of this many texels
const INVALID = 0xffffffff;

const FULLSCREEN_VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const COMMON = `
uniform highp sampler2D u_seeds;
uniform ivec2 u_size;
vec2 seedPos(uint id) {
  return texelFetch(u_seeds, ivec2(int(id % ${TEX_WIDTH}u), int(id / ${TEX_WIDTH}u)), 0).rg;
}
// Fragment -> image-space pixel coordinate (y down, like the sim).
vec2 imagePos(vec2 fc) {
  return vec2(floor(fc.x), float(u_size.y - 1) - floor(fc.y));
}`;

const SEED_VS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
flat out uint v_id;
void main() {
  uint id = uint(gl_VertexID);
  vec2 p = floor(seedPos(id));
  p = clamp(p, vec2(0.0), vec2(u_size) - 1.0);
  vec2 win = vec2(p.x + 0.5, float(u_size.y) - 1.0 - p.y + 0.5);
  gl_Position = vec4(win / vec2(u_size) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  v_id = id;
}`;

const SEED_FS = `#version 300 es
precision highp float;
precision highp int;
flat in uint v_id;
out uint o_id;
void main() { o_id = v_id; }`;

const JFA_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
${COMMON}
uniform usampler2D u_ids;
uniform int u_step;
out uint o_id;
float d2(vec2 a, vec2 b) { vec2 d = a - b; return dot(d, d); }
void main() {
  ivec2 g = ivec2(gl_FragCoord.xy);
  vec2 p = imagePos(gl_FragCoord.xy);
  uint best = texelFetch(u_ids, g, 0).r;
  float bestD = 3.4e38;
  if (best != ${INVALID}u) bestD = d2(p, seedPos(best));
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) continue;
      ivec2 q = g + ivec2(dx, dy) * u_step;
      if (q.x < 0 || q.y < 0 || q.x >= u_size.x || q.y >= u_size.y) continue;
      uint c = texelFetch(u_ids, q, 0).r;
      if (c == ${INVALID}u) continue;
      float d = d2(p, seedPos(c));
      if (d < bestD) { bestD = d; best = c; }
    }
  }
  o_id = best;
}`;

const SHADE_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D u_ids;
uniform highp sampler2D u_colors;
out vec4 o_color;
void main() {
  uint id = texelFetch(u_ids, ivec2(gl_FragCoord.xy), 0).r;
  if (id == ${INVALID}u) { o_color = vec4(0.0, 0.0, 0.0, 1.0); return; }
  o_color = vec4(texelFetch(u_colors, ivec2(int(id % ${TEX_WIDTH}u), int(id / ${TEX_WIDTH}u)), 0).rgb, 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error('shader compile failed: ' + gl.getShaderInfoLog(s));
  }
  return s;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('program link failed: ' + gl.getProgramInfoLog(p));
  }
  const uniforms = {};
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const name = gl.getActiveUniform(p, i).name;
    uniforms[name] = gl.getUniformLocation(p, name);
  }
  return { p, u: uniforms };
}

function makeTex(gl, internalFormat, format, type, w, h, data = null) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, data);
  return t;
}

export class VoronoiRenderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is not supported by this browser.');
    this.gl = gl;
    this.canvas = canvas;
    this.seedProg = program(gl, SEED_VS, SEED_FS);
    this.jfaProg = program(gl, FULLSCREEN_VS, JFA_FS);
    this.shadeProg = program(gl, FULLSCREEN_VS, SHADE_FS);
    this.vao = gl.createVertexArray();
    this.size = 0;
    this.n = 0;
    this.ids = [];
    this.fbos = [];
  }

  setSize(size) {
    if (size === this.size) return;
    const gl = this.gl;
    this.size = size;
    this.canvas.width = size;
    this.canvas.height = size;
    for (const t of this.ids) gl.deleteTexture(t);
    for (const f of this.fbos) gl.deleteFramebuffer(f);
    this.ids = [];
    this.fbos = [];
    for (let i = 0; i < 2; i++) {
      const t = makeTex(gl, gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT, size, size);
      const f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      this.ids.push(t);
      this.fbos.push(f);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** @param {Uint8Array} rgb seed colours, 3 bytes per seed */
  setSeeds(n, rgb) {
    const gl = this.gl;
    this.n = n;
    this.rows = Math.ceil(n / TEX_WIDTH);
    this.posBuf = new Float32Array(TEX_WIDTH * this.rows * 2);
    const rgba = new Uint8Array(TEX_WIDTH * this.rows * 4);
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = rgb[i * 3];
      rgba[i * 4 + 1] = rgb[i * 3 + 1];
      rgba[i * 4 + 2] = rgb[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
    if (this.seedTex) gl.deleteTexture(this.seedTex);
    if (this.colorTex) gl.deleteTexture(this.colorTex);
    this.seedTex = makeTex(gl, gl.RG32F, gl.RG, gl.FLOAT, TEX_WIDTH, this.rows, this.posBuf);
    this.colorTex = makeTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, TEX_WIDTH, this.rows, rgba);
  }

  /** @param {Float32Array} positions interleaved x,y per seed */
  updatePositions(positions) {
    const gl = this.gl;
    this.posBuf.set(positions.subarray(0, this.n * 2));
    gl.bindTexture(gl.TEXTURE_2D, this.seedTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TEX_WIDTH, this.rows, gl.RG, gl.FLOAT, this.posBuf);
  }

  render() {
    const gl = this.gl;
    const size = this.size;
    gl.viewport(0, 0, size, size);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    // 1) clear ids A
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[0]);
    gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([INVALID, 0, 0, 0]));

    // 2) splat seeds into A
    const sp = this.seedProg;
    gl.useProgram(sp.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.seedTex);
    gl.uniform1i(sp.u.u_seeds, 0);
    gl.uniform2i(sp.u.u_size, size, size);
    gl.drawArrays(gl.POINTS, 0, this.n);

    // 3) JFA passes
    const jp = this.jfaProg;
    gl.useProgram(jp.p);
    gl.uniform1i(jp.u.u_seeds, 0);
    gl.uniform1i(jp.u.u_ids, 1);
    gl.uniform2i(jp.u.u_size, size, size);
    let step = 1;
    while (step < size) step <<= 1;
    step >>= 1;
    let src = 0;
    while (step >= 1) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[1 - src]);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.ids[src]);
      gl.uniform1i(jp.u.u_step, step);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = 1 - src;
      step >>= 1;
    }

    // 4) shade to the canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sh = this.shadeProg;
    gl.useProgram(sh.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.ids[src]);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.uniform1i(sh.u.u_ids, 1);
    gl.uniform1i(sh.u.u_colors, 2);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Avoid a feedback loop warning next frame (texture 1 is also an fbo attachment).
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** Read the canvas back as top-down RGBA. Call right after render(). */
  readPixels() {
    const gl = this.gl;
    const s = this.size;
    const buf = new Uint8Array(s * s * 4);
    gl.readPixels(0, 0, s, s, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    const out = new Uint8Array(s * s * 4);
    const row = s * 4;
    for (let y = 0; y < s; y++) out.set(buf.subarray((s - 1 - y) * row, (s - y) * row), y * row);
    return out;
  }
}
