// Pen-plotter style renderings, after mitxela's plotterfun
// (https://github.com/mitxela/plotterfun): delaunay, spiral, halftone and
// longwave.
//
// Each one draws vector shapes on a canvas, which is then thresholded to the
// printer's 1-bit dots. Parameters live in `plotterParams` (settings.js).

export const PLOTTER_MODES = ['delaunay', 'spiral', 'halftone', 'longwave'];

/**
 * @param {{ gray: Float32Array, width: number, height: number }} photo  0 = black, 255 = white.
 * @param {{ x: number, y: number, width: number, height: number }[]} faces
 *   Face-and-hair regions as fractions of the photo size: delaunay gathers
 *   `faceShare` of its points there.
 * @returns {{ pixels: boolean[], width: number, height: number }}
 */
export function plotPhoto({ gray, width, height }, mode, params, faces = []) {
  const dark = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i += 1) dark[i] = Math.min(1, Math.max(0, 1 - gray[i] / 255));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const map = { dark, width, height, faces };
  const draw = { delaunay, spiral, halftone, longwave }[mode];
  draw(ctx, map, params);

  const { data } = ctx.getImageData(0, 0, width, height);
  const pixels = new Array(width * height);
  // Generous threshold: thin anti-aliased strokes must survive.
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = data[i * 4] < 160;
  return { pixels, width, height };
}

// --- Delaunay: the mesh of weighted Voronoi stippling (Secord 2002)

function delaunay(ctx, map, { points, iterations, gamma, lineWidth, faceShare }) {
  const s = relaxPoints(map, points, iterations, gamma, faceShare);
  // Two points are Delaunay neighbours when their Voronoi cells touch.
  const { owner, width, height } = s;
  const edges = new Set();
  const link = (a, b) => {
    if (a < 0 || b < 0 || a === b) return;
    edges.add(a < b ? a * s.count + b : b * s.count + a);
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (x + 1 < width) link(owner[i], owner[i + 1]);
      if (y + 1 < height) link(owner[i], owner[i + width]);
    }
  }

  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (const key of edges) {
    const a = Math.floor(key / s.count);
    const b = key % s.count;
    ctx.moveTo(s.xs[a] * s.scale, s.ys[a] * s.scale);
    ctx.lineTo(s.xs[b] * s.scale, s.ys[b] * s.scale);
  }
  ctx.stroke();
}

/**
 * Lloyd relaxation of points weighted by darkness, on a half-size map
 * (four times faster, and still finer than the mesh).
 *
 * With faces, `faceShare` of the points are relaxed on the faces only and
 * the rest elsewhere: once settled, Lloyd barely moves points from one area
 * to the other, so weighting the faces more can't set their share. The soft
 * edge of the face mask blends the two sets.
 */
function relaxPoints(map, wanted, iterations, gamma, faceShare = 0) {
  const scale = 2;
  const width = Math.floor(map.width / scale);
  const height = Math.floor(map.height / scale);
  const darkness = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          sum += map.dark[(y * scale + dy) * map.width + x * scale + dx];
        }
      }
      const w = Math.pow(sum / (scale * scale), gamma);
      darkness[y * width + x] = w > 0.01 ? w : 0;
    }
  }

  const random = mulberry32(1234);
  const owner = new Int32Array(width * height).fill(-1);
  const xs = new Float32Array(wanted);
  const ys = new Float32Array(wanted);
  let count = 0;
  for (const { weight, points } of splitOnFaces(darkness, faceMask(map.faces, width, height), wanted, faceShare)) {
    count += relaxSet(weight, points, iterations, width, height, random, xs.subarray(count), ys.subarray(count));
  }
  if (count === 0) return { xs: [], ys: [], count: 0, owner, width, height, scale };

  // One last pass with all the points together: whose cell each pixel is in,
  // for the Delaunay edges.
  const nearest = makeLocator(xs, ys, count, width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (darkness[i] > 0) owner[i] = nearest(x + 0.5, y + 0.5);
    }
  }
  return { xs, ys, count, owner, width, height, scale };
}

/** Splits the points between the faces and the rest, with a weight map each. */
function splitOnFaces(darkness, mask, wanted, share) {
  const all = [{ weight: darkness, points: wanted }];
  if (!mask || !(share > 0 && share < 1)) return all;
  const onFaces = darkness.map((d, i) => d * mask[i]);
  const elsewhere = darkness.map((d, i) => d * (1 - mask[i]));
  // Nothing dark on the faces, or nothing dark but them: nothing to split.
  if (!onFaces.some((w) => w > 0) || !elsewhere.some((w) => w > 0)) return all;
  const onFacesCount = Math.round(wanted * share);
  return [
    { weight: onFaces, points: onFacesCount },
    { weight: elsewhere, points: wanted - onFacesCount },
  ];
}

/**
 * Seeds `wanted` points by weight into `xs`/`ys` and relaxes them towards
 * their cells' weighted centroids. Returns how many could be seeded.
 */
function relaxSet(weight, wanted, iterations, width, height, random, xs, ys) {
  let maxWeight = 0;
  for (let i = 0; i < weight.length; i += 1) maxWeight = Math.max(maxWeight, weight[i]);
  if (maxWeight === 0 || wanted === 0) return 0;

  const randomDarkPixel = () => {
    for (let tries = 0; tries < 10000; tries += 1) {
      const i = Math.floor(random() * weight.length);
      if (random() * maxWeight < weight[i]) return i;
    }
    return -1;
  };

  let count = 0;
  for (; count < wanted; count += 1) {
    const i = randomDarkPixel();
    if (i < 0) break;
    xs[count] = (i % width) + random();
    ys[count] = Math.floor(i / width) + random();
  }
  if (count === 0) return 0;

  const sumW = new Float64Array(count);
  const sumX = new Float64Array(count);
  const sumY = new Float64Array(count);
  for (let pass = 0; pass < iterations; pass += 1) {
    const nearest = makeLocator(xs, ys, count, width, height);
    sumW.fill(0); sumX.fill(0); sumY.fill(0);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const w = weight[y * width + x];
        if (w === 0) continue;
        const o = nearest(x + 0.5, y + 0.5);
        sumW[o] += w;
        sumX[o] += w * (x + 0.5);
        sumY[o] += w * (y + 0.5);
      }
    }
    for (let k = 0; k < count; k += 1) {
      if (sumW[k] > 0) {
        xs[k] = sumX[k] / sumW[k];
        ys[k] = sumY[k] / sumW[k];
      } else {
        // Stranded on white paper: move it somewhere useful.
        const i = randomDarkPixel();
        if (i >= 0) { xs[k] = (i % width) + random(); ys[k] = Math.floor(i / width) + random(); }
      }
    }
  }
  return count;
}

/**
 * 1 inside the faces, 0 outside, with soft edges: an ellipse inscribed in
 * each region, fading out between 85 % and 115 % of its radius.
 */
function faceMask(faces = [], width, height) {
  if (!faces.length) return null;
  const mask = new Float32Array(width * height);
  for (const face of faces) {
    const rx = (face.width * width) / 2;
    const ry = (face.height * height) / 2;
    const cx = face.x * width + rx;
    const cy = face.y * height + ry;
    const x0 = Math.max(0, Math.floor(cx - rx * 1.15));
    const x1 = Math.min(width, Math.ceil(cx + rx * 1.15));
    const y0 = Math.max(0, Math.floor(cy - ry * 1.15));
    const y1 = Math.min(height, Math.ceil(cy + ry * 1.15));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const r = Math.hypot((x + 0.5 - cx) / rx, (y + 0.5 - cy) / ry);
        const m = Math.min(1, Math.max(0, (1.15 - r) / 0.3));
        const i = y * width + x;
        if (m > mask[i]) mask[i] = m;
      }
    }
  }
  return mask;
}

/** Nearest point lookup through a uniform grid of buckets. */
function makeLocator(xs, ys, count, width, height) {
  const size = Math.max(2, Math.ceil(Math.sqrt((width * height) / count)));
  const gw = Math.ceil(width / size);
  const gh = Math.ceil(height / size);
  const heads = new Int32Array(gw * gh).fill(-1);
  const next = new Int32Array(count);
  const cellOf = (v, n) => Math.min(n - 1, Math.max(0, Math.floor(v / size)));
  for (let k = 0; k < count; k += 1) {
    const c = cellOf(ys[k], gh) * gw + cellOf(xs[k], gw);
    next[k] = heads[c];
    heads[c] = k;
  }
  const maxRing = Math.max(gw, gh);

  return (x, y) => {
    const gx = cellOf(x, gw);
    const gy = cellOf(y, gh);
    let best = -1;
    let bestD = Infinity;
    for (let r = 0; r <= maxRing; r += 1) {
      for (let cy = gy - r; cy <= gy + r; cy += 1) {
        if (cy < 0 || cy >= gh) continue;
        const edgeRow = cy === gy - r || cy === gy + r;
        for (let cx = gx - r; cx <= gx + r; cx += edgeRow ? 1 : 2 * r) {
          if (cx < 0 || cx >= gw) continue;
          for (let k = heads[cy * gw + cx]; k >= 0; k = next[k]) {
            const dx = xs[k] - x;
            const dy = ys[k] - y;
            const d = dx * dx + dy * dy;
            if (d < bestD) { bestD = d; best = k; }
          }
        }
      }
      // Anything in the next ring is at least r cells away.
      if (best >= 0 && bestD <= (r * size) ** 2) break;
    }
    return best;
  };
}

// --- Spiral: one Archimedean spiral from the centre, squiggling where dark

function spiral(ctx, map, { turns, amplitude, wavelength, step, blank, lineWidth }) {
  const { width, height } = map;
  const cx = width / 2;
  const cy = height / 2;
  const maxRadius = Math.hypot(cx, cy);
  const spacing = maxRadius / turns;
  const tone = boxBlur(map, Math.round(spacing / 2));

  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  let penDown = false;
  let phase = 0;
  let angle = 0;
  for (;;) {
    const r = (spacing * angle) / (Math.PI * 2);
    if (r > maxRadius) break;
    const bx = cx + r * Math.cos(angle);
    const by = cy + r * Math.sin(angle);
    const d = sample(tone, bx, by);
    if (d < blank) {
      penDown = false;
    } else {
      const offset = r + Math.sin(phase) * amplitude * (spacing / 2) * d;
      const x = cx + offset * Math.cos(angle);
      const y = cy + offset * Math.sin(angle);
      if (penDown) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      penDown = true;
    }
    phase += (Math.PI * 2 * step) / wavelength;
    angle += step / Math.max(r, step);
  }
  ctx.stroke();
}

// --- Halftone: dots on a rotated grid, area proportional to darkness

function halftone(ctx, map, { cellSize, angle, dotScale }) {
  const { width, height } = map;
  const tone = boxBlur(map, Math.round(cellSize / 2));
  const cos = Math.cos((angle * Math.PI) / 180);
  const sin = Math.sin((angle * Math.PI) / 180);
  const cx = width / 2;
  const cy = height / 2;
  const reach = Math.ceil(Math.hypot(cx, cy) / cellSize) + 1;

  ctx.beginPath();
  for (let j = -reach; j <= reach; j += 1) {
    for (let i = -reach; i <= reach; i += 1) {
      const x = cx + (i * cos - j * sin) * cellSize;
      const y = cy + (i * sin + j * cos) * cellSize;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const r = (cellSize / 2) * dotScale * Math.sqrt(sample(tone, x, y));
      if (r < 0.4) continue;
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

// --- Longwave: horizontal lines whose waves get tighter where dark

function longwave(ctx, map, { lines, frequency, amplitude, step, blank, lineWidth }) {
  const { width, height } = map;
  const spacing = height / lines;
  const tone = boxBlur(map, Math.round(spacing / 2));

  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (let n = 0; n < lines; n += 1) {
    const y0 = (n + 0.5) * spacing;
    let phase = 0;
    let penDown = false;
    for (let x = 0; x <= width; x += step) {
      const d = sample(tone, x, y0);
      phase += Math.PI * 2 * frequency * d * step;
      if (d < blank) { penDown = false; continue; }
      const y = y0 + Math.sin(phase) * amplitude * (spacing / 2);
      if (penDown) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      penDown = true;
    }
  }
  ctx.stroke();
}

// --- Helpers

/** Box blur of the darkness map through a summed-area table. */
function boxBlur({ dark, width, height }, radius) {
  if (radius < 1) return { dark, width, height };
  const stride = width + 1;
  const table = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      row += dark[y * width + x];
      table[(y + 1) * stride + x + 1] = table[y * stride + x + 1] + row;
    }
  }
  const out = new Float32Array(dark.length);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const sum = table[y1 * stride + x1] - table[y0 * stride + x1]
        - table[y1 * stride + x0] + table[y0 * stride + x0];
      out[y * width + x] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return { dark: out, width, height };
}

function sample({ dark, width, height }, x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  if (xi < 0 || xi >= width || yi < 0 || yi >= height) return 0;
  return dark[yi * width + xi];
}

/** Small seeded PRNG: the same photo always gives the same mesh. */
function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
