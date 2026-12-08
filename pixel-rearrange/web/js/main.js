import { initImage } from './sim.js';
import { VoronoiRenderer } from './renderer.js';
import { GifEncoder, buildPalette } from './gif.js';
const DEFAULT_RESOLUTION = 1024;
const GIF_FRAMERATE = 8;
const GIF_RESOLUTION = 400;
const GIF_MAX_FRAMES = 140;
const GIF_MAX_SIZE = 10 * 1024 * 1024;
const GIF_STEPS_PER_FRAME = Math.trunc(60 / GIF_FRAMERATE);
const PLAYBACK_STEPS = GIF_MAX_FRAMES * GIF_STEPS_PER_FRAME;

const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------------------
// image helpers

const scratch = document.createElement('canvas');
const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });

/** Draw an image into a w x h canvas and return its RGBA pixels. */
function pixelsOf(img, sx, sy, sw, sh, w, h) {
  scratch.width = w;
  scratch.height = h;
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = 'high';
  scratchCtx.clearRect(0, 0, w, h);
  scratchCtx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  return scratchCtx.getImageData(0, 0, w, h).data;
}

function rgbaToRgb(rgba) {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = rgba[i * 4];
    out[i * 3 + 1] = rgba[i * 4 + 1];
    out[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return out;
}

const imgW = (img) => img.naturalWidth || img.width;
const imgH = (img) => img.naturalHeight || img.height;

/**
 * Port of CropScale::apply: crop a square (zoom >= 1, offsets in [-1, 1]) and
 * resize it to sidelen. Returns RGBA pixels.
 */
function cropScale(img, crop, sidelen) {
  const w = imgW(img);
  const h = imgH(img);
  if (crop.mode === 'contain') {
    scratch.width = scratch.height = sidelen;
    const factor = sidelen / Math.max(w, h) * crop.scale;
    const dw = w * factor, dh = h * factor;
    scratchCtx.fillStyle = '#000';
    scratchCtx.fillRect(0, 0, sidelen, sidelen);
    scratchCtx.imageSmoothingQuality = 'high';
    scratchCtx.drawImage(img, (sidelen-dw)*(1+crop.x)/2, (sidelen-dh)*(1+crop.y)/2, dw, dh);
    return scratchCtx.getImageData(0, 0, sidelen, sidelen).data;
  }
  const s = Math.max(crop.scale, 1);
  let cs = Math.max(Math.floor(Math.min(w, h) / s), 1);
  cs = Math.min(cs, w, h);
  const xn = (Math.min(Math.max(crop.x, -1), 1) + 1) * 0.5;
  const yn = (Math.min(Math.max(crop.y, -1), 1) + 1) * 0.5;
  const x0 = Math.floor(xn * Math.max(w - cs, 0));
  const y0 = Math.floor(yn * Math.max(h - cs, 0));
  return pixelsOf(img, x0, y0, cs, cs, sidelen, sidelen);
}

/** Downscale huge images to at most 512px on the long side (ensure_reasonable_size). */
function reasonableSize(bitmap) {
  const max = 512;
  const w = bitmap.width;
  const h = bitmap.height;
  const scale = Math.min(1, max / w, max / h);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bitmap, 0, 0, c.width, c.height);
  return c;
}

function presetNameFromFile(fileName) {
  let n = fileName;
  const dot = n.lastIndexOf('.');
  if (dot > 0) n = n.slice(0, dot);
  if (!n) n = '未命名';
  return [...n].slice(0, 20).join('');
}

let toastTimer;
function showError(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}

// ---------------------------------------------------------------------------
// app state

const state = {
  result: null,
  step: 0,
  seek: null,
  speed: 1,
  loading: new Set(),
  sim: null,
  positions: null,
  size: DEFAULT_RESOLUTION,
  animate: true,
  reverse: false,
  generating: null, // { worker }
  gif: null, // recording state
  config: {
    source: null, target: null,
    srcCrop: { x: 0, y: 0, scale: 1 },
    tgtCrop: { x: 0, y: 0, scale: 1 },
    sidelen: 128, proximity: 13, algorithm: 'genetic',
  },
};

const viewCanvas = $('#view');
const previewCanvas = $('#preview');
let renderer;
try {
  renderer = new VoronoiRenderer(viewCanvas);
} catch (e) {
  showError("浏览器无法启用 WebGL2，请在 Edge 或 Chrome 中开启图形加速。");
  throw e;
}

function loadSim(preset, size, prepare) {
  const { sim, positions, colors } = initImage(size, preset);
  if (prepare) sim.preparePlay(positions, state.reverse);
  state.step = 0;
  state.seek = null;
  showPlaybackPosition(0);
  state.sim = sim;
  state.positions = positions;
  state.size = size;
  renderer.setSize(size);
  renderer.setSeeds(sim.n, colors);
  renderer.updatePositions(positions);
}

const settingsEl = $('#settings');
const workspace = $('main');
const timeline = $('#timeline');
timeline.max = PLAYBACK_STEPS;

function showPlaybackPosition(step) {
  timeline.value = step;
  $('#percentage').value = Math.round(100 * step / PLAYBACK_STEPS) + '%';
}

function rewind() {
  state.sim.preparePlay(state.positions, state.reverse);
  state.step = 0;
  state.seek = null;
  renderer.updatePositions(state.positions);
  showPlaybackPosition(0);
}

timeline.oninput = () => {
  const step = Number(timeline.value);
  if (step < state.step) rewind();
  state.seek = step;
  state.animate = false;
  showPlaybackPosition(step);
};
$('#speed').oninput = (event) => {
  state.speed = Number(event.target.value);
  $('#speed-value').value = state.speed + '×';
};
$('#edit-crop').onclick = () => {
  workspace.classList.toggle('editing');
  syncControls();
};

function syncControls() {
  const busy = Boolean(state.generating || state.gif);
  const ready = Boolean(state.config.source && state.config.target);
  const started = workspace.classList.contains('has-started');
  const editing = workspace.classList.contains('editing');
  $('#start').disabled = busy || !ready || state.loading.size > 0;
  $('#start').hidden = !ready || (started && !editing);
  $('#edit-crop').hidden = !started || !ready;
  $('.playback').hidden = !state.result;
  for (const element of settingsEl.querySelectorAll('.adjust')) element.hidden = !ready;
  timeline.disabled = $('#speed').disabled = busy;
  for (const id of ['#play', '#reverse', '#save-gif']) {
    $(id).disabled = busy || !state.result;
  }
  settingsEl.disabled = busy;
}

$('#play').onclick = () => {
  rewind();
  state.animate = true;
};

$('#reverse').onchange = (e) => {
  state.reverse = e.target.checked;
  loadSim(state.result, DEFAULT_RESOLUTION, true);
  state.animate = true;
};

function drawCropPreview(which) {
  const cfg = state.config;
  const col = settingsEl.querySelector(`.img-col[data-which="${which}"]`);
  const canvas = col.querySelector('canvas');
  const img = cfg[which];
  const crop = which === 'source' ? cfg.srcCrop : cfg.tgtCrop;
  const px = cropScale(img, crop, 128);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px), 128, 128), 0, 0);
  const overlay = $('#align').getContext('2d');
  overlay.clearRect(0, 0, 128, 128);
  if (cfg.source && cfg.target) {
    for (const slot of ['source', 'target']) {
      overlay.globalAlpha = slot === 'source' ? 1 : 0.5;
      overlay.drawImage(settingsEl.querySelector('[data-which="' + slot + '"] canvas'), 0, 0);
    }
    overlay.globalAlpha = 1;
  }
}

for (const which of ['source', 'target']) {
  const col = settingsEl.querySelector(`.img-col[data-which="${which}"]`);
  col.querySelector('.fit').onchange = (event) => {
    const crop = which === 'source' ? state.config.srcCrop : state.config.tgtCrop;
    crop.mode = event.target.value;
    if (state.config[which]) drawCropPreview(which);
  };
  const input = col.querySelector('input[type=file]');
  const button = col.querySelector('.change');
  const fileStatus = col.querySelector('.file-status');
  col.querySelectorAll('input[type=range]').forEach((slider) => {
    slider.oninput = () => {
      const crop = which === 'source' ? state.config.srcCrop : state.config.tgtCrop;
      crop[slider.dataset.k] = Number(slider.value);
      if (state.config[which]) drawCropPreview(which);
    };
  });
  button.onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    input.value = '';
    const previousStatus = fileStatus.textContent;
    state.loading.add(which);
    button.disabled = true;
    fileStatus.textContent = '正在读取…';
    syncControls();
    try {
      // A typeless blob lets the decoder recognize the bytes even when the extension is wrong.
      const bitmap = await createImageBitmap(file.slice());
      try {
        state.config[which] = reasonableSize(bitmap);
      } finally {
        bitmap.close();
      }
      drawCropPreview(which);
      col.querySelector('canvas').hidden = false;
      button.textContent = which === 'source' ? '更换源图' : '更换目标图';
      workspace.classList.add('editing');
      fileStatus.textContent = file.name;
      if (which === 'source') state.config.name = presetNameFromFile(file.name);
    } catch {
      fileStatus.textContent = previousStatus;
      showError(`无法读取「${file.name}」。请检查文件能否正常打开，或重新导出为 PNG / JPEG。`);
    } finally {
      state.loading.delete(which);
      button.disabled = false;
      syncControls();
    }
  };
}

$('#sidelen').oninput = (e) => {
  state.config.sidelen = Number(e.target.value);
  $('#sidelen-out').value = e.target.value;
};
$('#proximity').oninput = (e) => {
  state.config.proximity = Number(e.target.value);
  $('#proximity-out').value = e.target.value;
};
$('#algorithm').onchange = (e) => (state.config.algorithm = e.target.value);
$('#start').onclick = () => startGeneration(state.config);

// ---------------------------------------------------------------------------
// generation

const progressEl = $('#progress');

function setProgress(label, value) {
  $('#progress-label').textContent = label;
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  $('#progress-fill').style.width = pct + '%';
  $('#progress-pct').textContent = pct + '%';
}

function showPreview(sidelen, rgb) {
  if (previewCanvas.width !== sidelen) {
    previewCanvas.width = sidelen;
    previewCanvas.height = sidelen;
  }
  const rgba = new Uint8ClampedArray(sidelen * sidelen * 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgba[i] = rgb[j];
    rgba[i + 1] = rgb[j + 1];
    rgba[i + 2] = rgb[j + 2];
    rgba[i + 3] = 255;
  }
  previewCanvas.getContext('2d').putImageData(new ImageData(rgba, sidelen, sidelen), 0, 0);
  previewCanvas.hidden = false;
}

function endGeneration() {
  if (state.generating) {
    state.generating.worker.terminate();
    URL.revokeObjectURL(state.generating.workerUrl);
  }
  state.generating = null;
  previewCanvas.hidden = true;
  progressEl.hidden = true;
  syncControls();
}

function startGeneration(cfg) {
  workspace.classList.add('has-started');
  workspace.classList.remove('editing');
  syncControls();
  const sidelen = cfg.sidelen;
  const n = sidelen * sidelen;
  const source = rgbaToRgb(cropScale(cfg.source, cfg.srcCrop, sidelen));
  const target = rgbaToRgb(cropScale(cfg.target, cfg.tgtCrop, sidelen));
  const weights = new Float64Array(n);
  weights.fill(255);
  // keep proximity importance consistent across resolutions
  const proximity = Math.trunc(cfg.proximity / (sidelen / 128));
  const name = cfg.name.trim() || '未命名';

  const previous = state.result;
  const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  if (previous && previous.width === sidelen && previous.proximity === proximity &&
      previous.algorithm === cfg.algorithm && sameBytes(previous.sourceImg, source) &&
      sameBytes(previous.targetImg, target)) {
    previous.name = name;
    rewind();
    state.animate = true;
    return;
  }
  const workerUrl = URL.createObjectURL(new Blob([$('#worker-source').textContent], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
  state.generating = { worker, workerUrl };
  syncControls();
  setProgress('正在准备…', 0);
  progressEl.hidden = false;
  $('#cancel-progress').onclick = endGeneration;
  showPreview(sidelen, source);

  worker.onmessage = async (e) => {
    const msg = e.data;
    if (state.generating?.worker !== worker) return;
    switch (msg.type) {
      case 'progress':
        setProgress('正在匹配像素…', msg.value);
        break;
      case 'preview':
        showPreview(sidelen, msg.data);
        break;
      case 'error':
        endGeneration();
        showError('计算失败：' + msg.message);
        break;
      case 'done': {
        endGeneration();
        const preset = {
          name,
          width: sidelen,
          sourceImg: source,
          targetImg: target, proximity, algorithm: cfg.algorithm,
          assignments: msg.assignments,
        };
        state.result = preset;
        loadSim(preset, DEFAULT_RESOLUTION, true);
        state.animate = true;
        syncControls();
        break;
      }
    }
  };
  worker.onerror = (e) => {
    endGeneration();
    showError('计算失败：' + (e.message || '未知错误'));
  };
  worker.postMessage({ algorithm: cfg.algorithm, sidelen, source, target, weights, proximity });
}

// ---------------------------------------------------------------------------
// gif recording

$('#save-gif').onclick = () => {
  if (state.gif || state.generating) return;
  const preset = state.result;
  const palette = buildPalette(preset.sourceImg);
  loadSim(preset, GIF_RESOLUTION, true);
  state.gif = {
    encoder: new GifEncoder(GIF_RESOLUTION, GIF_RESOLUTION, palette),
    frames: 0,
    delay: Math.max(2, Math.round(100 / (GIF_FRAMERATE * state.speed))),
    name: (state.reverse ? '倒放_' : '重排_') + preset.name,
  };
  state.animate = true;
  syncControls();
  setProgress('正在生成 GIF…', 0);
  progressEl.hidden = false;
  $('#cancel-progress').onclick = () => stopGif(false);
};

function stopGif(save) {
  const gif = state.gif;
  state.gif = null;
  progressEl.hidden = true;
  if (save && gif) {
    const blob = new Blob([gif.encoder.finish()], { type: 'image/gif' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = gif.name + '.gif';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  loadSim(state.result, DEFAULT_RESOLUTION, true);
  state.animate = true;
  syncControls();
}

function gifStep() {
  const gif = state.gif;
  renderer.updatePositions(state.positions);
  renderer.render();
  const rgba = renderer.readPixels();
  gif.encoder.addFrame(rgba, gif.delay);
  gif.frames++;
  setProgress('正在生成 GIF…', gif.frames / GIF_MAX_FRAMES);
  if (gif.frames >= GIF_MAX_FRAMES || gif.encoder.size > GIF_MAX_SIZE) {
    stopGif(true);
    return;
  }
  for (let i = 0; i < GIF_STEPS_PER_FRAME; i++) state.sim.update(state.positions, state.size);
}

// ---------------------------------------------------------------------------
// main loop: fixed 60 Hz simulation steps, render every animation frame

const STEP_MS = 1000 / 60;
let last = performance.now();
let acc = 0;

function frame(now) {
  requestAnimationFrame(frame);
  acc = Math.min(acc + (now - last) * state.speed, STEP_MS * 12);
  last = now;
  if (!state.sim) return;

  if (state.gif) {
    gifStep();
    return;
  }
  if (state.generating) return; // the preview canvas is showing

  const previousStep = state.step;
  if (state.seek !== null) {
    for (let n = 0; state.step < state.seek && n < 12; n++, state.step++) {
      state.sim.update(state.positions, state.size);
    }
    if (state.step === state.seek) state.seek = null;
  } else if (state.animate) {
    while (acc >= STEP_MS && state.step < PLAYBACK_STEPS) {
      state.sim.update(state.positions, state.size);
      acc -= STEP_MS;
      state.step++;
    }
    showPlaybackPosition(state.step);
    if (state.step === PLAYBACK_STEPS) state.animate = false;
  }
  if (state.step !== previousStep) renderer.updatePositions(state.positions);
  renderer.render();
}

// ---------------------------------------------------------------------------
// boot

syncControls();
requestAnimationFrame(frame);
