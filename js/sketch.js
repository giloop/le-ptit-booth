// Line-art sketch with the "Informative Drawings" model (Caroline Chan,
// MIT), converted to ONNX by josephrocca/image-to-line-art-js (MIT).
// Runs with onnxruntime-web: on the GPU through WebGPU when the browser
// has it, else on the CPU through WebAssembly.

import * as ort from '../vendor/onnxruntime-web/ort.webgpu.esm.js';
import { fetchWithProgress } from './matting.js';

const MODEL_URL = new URL('../models/informative-drawings/model.onnx', import.meta.url).href;

// Renamed from .mjs, which some servers send without a JavaScript MIME type.
ort.env.wasm.wasmPaths = {
  mjs: new URL('../vendor/onnxruntime-web/ort-wasm-simd-threaded.jsep.esm.js', import.meta.url).href,
  wasm: new URL('../vendor/onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm', import.meta.url).href,
};

let session = null;
let backend = null;
let loading = null;
// The last drawing, reused while only the threshold changes.
let last = null; // { image, width, lines }

/**
 * Loads the model once (17 MB). `onProgress(fraction)` receives the
 * download progress, 0 to 1. Resolves to 'WebGPU' or 'CPU'.
 */
export function loadSketchModel(onProgress = () => {}) {
  loading ??= (async () => {
    const model = await fetchWithProgress(MODEL_URL, onProgress);
    if (navigator.gpu) {
      try {
        session = await ort.InferenceSession.create(model, { executionProviders: ['webgpu'] });
        backend = 'WebGPU';
      } catch (error) {
        console.warn('Sketch model: WebGPU failed, falling back to CPU', error);
      }
    }
    if (!session) {
      session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
      backend = 'CPU';
    }
    return backend;
  })().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

export const isSketchModelLoaded = () => session !== null;

/**
 * Draws `image` (3:4, transparent areas count as white paper) as line art,
 * `width` pixels wide (the model works on multiples of 4).
 * @returns {Promise<HTMLCanvasElement>} Grey lines on white, `width` × 4/3 `width`.
 */
export async function drawLines(image, width = 384) {
  if (last && last.image === image && last.width === width) return last.lines;
  await loadSketchModel();

  const w = Math.max(64, Math.round(width / 4) * 4);
  const h = Math.round((w * 4) / 3 / 4) * 4;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  // RGBA bytes → planar RGB floats, 0 to 1.
  const size = w * h;
  const input = new Float32Array(3 * size);
  for (let i = 0; i < size; i += 1) {
    input[i] = data[i * 4] / 255;
    input[size + i] = data[i * 4 + 1] / 255;
    input[2 * size + i] = data[i * 4 + 2] / 255;
  }

  const results = await session.run({ input: new ort.Tensor('float32', input, [1, 3, h, w]) });
  const output = results.output;
  const [, , oh, ow] = output.dims;
  const values = await output.getData();
  output.dispose?.();

  const lines = document.createElement('canvas');
  lines.width = ow;
  lines.height = oh;
  const linesCtx = lines.getContext('2d');
  const pixels = linesCtx.createImageData(ow, oh);
  for (let i = 0; i < ow * oh; i += 1) {
    const v = Math.round(Math.min(1, Math.max(0, values[i])) * 255);
    pixels.data[i * 4] = v;
    pixels.data[i * 4 + 1] = v;
    pixels.data[i * 4 + 2] = v;
    pixels.data[i * 4 + 3] = 255;
  }
  linesCtx.putImageData(pixels, 0, 0);

  last = { image, width, lines };
  return lines;
}
