// Face detection with MediaPipe's BlazeFace (short range, 230 KB), used to
// gather the Delaunay mesh on faces. Not critical: on any failure, no face is found.

import { FaceDetector } from '../vendor/mediapipe/vision_bundle.esm.js';
import { WASM_FILES } from './matting.js';

const MODEL_URL = new URL('../models/mediapipe/blaze_face_short_range.tflite', import.meta.url).href;

// BlazeFace boxes run from the eyebrows to the chin: widen and raise them so
// that the region takes in the forehead and the hair.
const GROW_SIDES = 0.35; // of the box width, on each side
const GROW_TOP = 0.75;   // of the box height
const GROW_BOTTOM = 0.1; // of the box height

let detector = null;
let loading = null;

/** Loads the detector once. The CPU is fast enough and spares fragile phone GPUs. */
export function loadFaceDetector() {
  loading ??= FaceDetector.createFromOptions(WASM_FILES, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
    runningMode: 'IMAGE',
    minDetectionConfidence: 0.5,
  }).then((created) => {
    detector = created;
  }).catch((error) => {
    console.warn('Face detector unavailable', error);
    loading = null;
  });
  return loading;
}

/**
 * Finds the faces in `canvas`.
 * @returns {Promise<{ x: number, y: number, width: number, height: number }[]>}
 *   Face-and-hair regions, as fractions of the image size (0 to 1).
 */
export async function detectFaces(canvas) {
  await loadFaceDetector();
  if (!detector) return [];
  try {
    const { detections } = detector.detect(canvas);
    return detections.map(({ boundingBox: box }) => {
      const x0 = box.originX - box.width * GROW_SIDES;
      const x1 = box.originX + box.width * (1 + GROW_SIDES);
      const y0 = box.originY - box.height * GROW_TOP;
      const y1 = box.originY + box.height * (1 + GROW_BOTTOM);
      return {
        x: x0 / canvas.width,
        y: y0 / canvas.height,
        width: (x1 - x0) / canvas.width,
        height: (y1 - y0) / canvas.height,
      };
    });
  } catch (error) {
    console.warn('Face detection failed', error);
    return [];
  }
}
