// Booth settings, remembered on this device only.

const STORAGE_KEY = 'pocketbooth.settings.v1';

export const defaults = {
  title: "Le P'tit Booth",
  subtitle: '',
  showDate: true,
  removeBackground: true,
  matteModel: 'selfie',
  countdown: 3,
  brightness: 20,
  contrast: 25,
  dither: 'floyd',
  density: 0,
  facingMode: 'user',
};

/**
 * Parameters of the drawn renderings picked in "Tramage" (plotterfun styles
 * and the sketch). They are not in the settings sheet: tweak them here, or
 * with the tuning bench in dev/. Lengths are in printer dots (8 dots = 1 mm),
 * the photo is 384 × 512 dots.
 */
export const plotterParams = {
  // Line art drawn by the "Informative Drawings" model (sketch.js).
  sketch: {
    resolution: 384,   // model input width, in pixels (slower when larger)
    threshold: 0.7,    // grey strokes darker than this turn black (0 to 1)
    bold: 0,           // thickens the strokes by this many dots
  },
  // Weighted Voronoi stippling, drawn as the triangle mesh joining the points.
  delaunay: {
    points: 2000,
    iterations: 300,
    gamma: .5,
    lineWidth: 1,
    faceShare: 0.8,    // share of the points on the faces and hair, when found (0 = off)
  },
  // One spiral from the centre, squiggling where the photo is dark.
  spiral: {
    turns: 75,        // number of turns (sets the spacing between rings)
    amplitude: 0.9,    // squiggle height, 1 = touches the next ring
    wavelength: 10,     // squiggle period along the spiral
    step: 0.4,         // sampling step along the spiral
    blank: 0.04,       // the pen lifts where darkness is under this (0 to 1)
    lineWidth: 1.2,
  },
  // Dots on a rotated grid, like printed newspapers.
  halftone: {
    cellSize: 6,       // grid pitch
    angle: 45,         // grid rotation, degrees
    dotScale: 1.2,     // 1 = black dots just fill the cell width
  },
  // Horizontal lines whose waves get tighter where the photo is dark.
  longwave: {
    lines: 56,         // number of lines
    frequency: 0.25,   // waves per dot on black areas
    amplitude: 0.9,    // wave height, 1 = touches the next line
    step: 0.5,         // sampling step along the line
    blank: 0.04,       // the pen lifts where darkness is under this (0 to 1)
    lineWidth: 1.2,
  },
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const stored = raw ? JSON.parse(raw) : {};
    // The old default title was saved along with any other setting change.
    if (stored.title === "Le P'tit Booth") delete stored.title;
    // Settings saved before the matting switch carry the old "medium" density
    // default: move them once to the new, lighter one.
    if (!('removeBackground' in stored)) delete stored.density;
    // The stipples rendering is gone.
    if (stored.dither === 'stipples') delete stored.dither;
    return { ...defaults, ...stored };
  } catch {
    return { ...defaults };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Private mode or storage disabled: settings just won't persist.
  }
}

const CHECKBOXES = ['showDate', 'removeBackground'];

/** Fills the settings form and keeps `settings` in sync as it changes. */
export function bindSettingsForm(form, settings, onChange) {
  const fields = form.elements;
  const outputs = { brightness: fields.brightnessOut, contrast: fields.contrastOut };

  const showOutput = (name) => {
    if (!outputs[name]) return;
    const value = Number(fields[name].value);
    outputs[name].value = value > 0 ? `+${value}` : String(value);
  };

  for (const name of ['title', 'subtitle', 'matteModel', 'countdown', 'brightness', 'contrast', 'dither', 'density']) {
    fields[name].value = settings[name];
    showOutput(name);
  }
  for (const name of CHECKBOXES) fields[name].checked = settings[name];

  form.addEventListener('input', (event) => {
    const { name } = event.target;
    if (!(name in settings)) return;
    if (CHECKBOXES.includes(name)) settings[name] = fields[name].checked;
    else if (['countdown', 'brightness', 'contrast', 'density'].includes(name)) settings[name] = Number(fields[name].value);
    else settings[name] = fields[name].value;
    showOutput(name);
    saveSettings(settings);
    onChange?.(name);
  });
}
