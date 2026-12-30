// Thin wrapper around PocketPrinter5890 for the booth: one printer, one job at a time.

import { PocketPrinter, WebBluetoothTransport } from '../vendor/pocketprinter5890/index.js';

// iPadOS reports itself as a Mac, hence the touch check.
export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Opened from a Home Screen icon: Safari extensions such as beacio don't run there. */
export const isStandalone = () => navigator.standalone === true
  || window.matchMedia?.('(display-mode: standalone)').matches === true;

/** Why Web Bluetooth is missing here, for the person at the booth. */
export function unsupportedMessage() {
  if (!window.isSecureContext) {
    return `Bluetooth indisponible : cette adresse (${location.origin}) n'est pas sécurisée. Ouvrez la page en https.`;
  }
  if (isIOS() && isStandalone()) {
    return 'Bluetooth indisponible : ouvert depuis l’écran d’accueil, où les extensions Safari ne fonctionnent pas. '
      + 'Ouvrez le site dans Safari, avec beacio activé pour ce site.';
  }
  return isIOS()
    ? 'Bluetooth indisponible : ouvrez la page dans Safari, avec l’extension beacio activée et autorisée pour ce site, puis rechargez.'
    : 'Bluetooth indisponible dans ce navigateur : utilisez Chrome ou Edge.';
}

/** After this long, a connection still waiting for the chooser probably never showed one. */
export const CHOOSER_HINT_MS = 15000;
export const chooserHint = () => (isIOS()
  ? 'Le sélecteur ne s’est pas ouvert ? Vérifiez Réglages › Confidentialité › Bluetooth › beacio, puis rechargez la page.'
  : 'Le sélecteur ne s’est pas ouvert ? Vérifiez que le Bluetooth est activé, puis rechargez la page.');

// How the job is written to the printer. print-test.html compares these on a
// real device. What was seen with the test pattern:
// - 'standard' (no response, as many writes as the credits allow): fine on
//   Android, poor on iPhone (CoreBluetooth drops writes when its queue is full),
//   and on Windows the printer crashed with 23 writes out for 8 credits.
// - 'response180' (each write confirmed): fine on Windows, but slow on iPhone
//   and so slow on Android that the printer stops between bands (white lines).
// - 'window4' and 'window2' sit in between: no response, but at most that many
//   writes the printer hasn't credited yet, counted afresh for each ticket.
export const PRINT_PROFILES = {
  window4: { label: 'Sans réponse, 180 octets, 4 en attente', response: false, chunk: 180, gapMs: 0, window: 4 },
  window2: { label: 'Sans réponse, 180 octets, 2 en attente', response: false, chunk: 180, gapMs: 0, window: 2 },
  standard: { label: 'Sans réponse, 180 octets (bien sur Android, a planté sous Windows)', response: false, chunk: 180, gapMs: 0 },
  response180: { label: 'Avec réponse, 180 octets', response: true, chunk: 180, gapMs: 0 },
  response100: { label: 'Avec réponse, 100 octets', response: true, chunk: 100, gapMs: 0 },
  response20: { label: 'Avec réponse, 20 octets', response: true, chunk: 20, gapMs: 0 },
  paced100: { label: 'Sans réponse, 100 octets, 30 ms', response: false, chunk: 100, gapMs: 30 },
  paced20: { label: 'Sans réponse, 20 octets, 15 ms', response: false, chunk: 20, gapMs: 15 },
};

const PROFILE_KEY = 'pocketbooth.printProfile';
// The profiles that worked on each system, until the window ones are tried.
const isAndroid = () => /Android/.test(navigator.userAgent);
const defaultProfile = () => (isAndroid() ? 'standard' : 'response180');

/** The profile picked in print-test.html, else the default for this device. */
function storedProfile() {
  try {
    const name = localStorage.getItem(PROFILE_KEY);
    if (name in PRINT_PROFILES) return name;
  } catch {
    // Storage disabled: use the default.
  }
  return defaultProfile();
}

export function saveProfile(name) {
  try {
    localStorage.setItem(PROFILE_KEY, name);
  } catch {
    // Storage disabled: the choice just won't persist.
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// iOS Web Bluetooth bridges (Bluefy, Beacio…) reject write-without-response
// with "rate exceeded" when CoreBluetooth's queue is full, instead of waiting
// like Chrome does. Retry with backoff, and keep a minimum gap between writes
// that widens on every rejection so the rest of the job stops hitting it.
const MAX_RETRIES = 8;
const MAX_GAP_MS = 50;

// With a bridge, credit frames may never reach us: don't wait 30 s per chunk.
const CREDIT_TIMEOUT_MS = 3000;
const CREDIT_TIMEOUTS_BEFORE_GIVING_UP = 2;

// The printer sometimes crashes in the middle of a ticket. This bounds the time
// without any progress, not the whole job: a healthy slow print may take longer.
const STALL_TIMEOUT_MS = 10000;

/** A print in progress: fails when the printer goes away or stops responding. */
class PrintJob {
  constructor() {
    this.failed = new Promise((_, reject) => { this.reject = reject; });
    this.failed.catch(() => {}); // Also reported through guard().
    this.progress();
  }

  /** Something got through: restart the stall timer. */
  progress() {
    clearTimeout(this.timer);
    if (this.error) return;
    this.timer = setTimeout(() => this.fail('stalled', 'l’imprimante ne répond plus'), STALL_TIMEOUT_MS);
  }

  fail(code, message) {
    if (this.error) return;
    this.error = Object.assign(new Error(message), { code });
    clearTimeout(this.timer);
    this.reject(this.error);
  }

  /** Waits for `promise`, unless the job fails first. */
  guard(promise) {
    return Promise.race([this.failed, promise]);
  }

  end() {
    clearTimeout(this.timer);
  }
}

function isRateError(error) {
  return /rate|exceed|busy|in progress|queue/i.test(String(error?.message ?? error));
}

// Window profiles: how long to wait for a credit before assuming it was lost.
const WINDOW_WAIT_MS = 500;

const newStats = () => ({
  writes: 0, bytes: 0, rejections: 0, creditFrames: 0, creditTimeouts: 0,
  credits: 0, inFlightMax: 0, windowTimeouts: 0, forgiven: 0,
});

class PacedBluetoothTransport extends WebBluetoothTransport {
  profile = PRINT_PROFILES.standard;
  gapMs = 0;
  lastWrite = 0;
  stats = newStats();

  useProfile(profile) {
    this.profile = profile;
    this.maxChunkSize = profile.chunk;
    this.gapMs = profile.gapMs;
  }

  /** Whether the printer's write characteristic accepts writes with response. */
  get supportsResponse() {
    return Boolean(this.writeCharacteristic?.properties?.write);
  }

  async connect() {
    this.gapMs = this.profile.gapMs;
    return super.connect();
  }

  async write(bytes) {
    const withResponse = this.profile.response && this.supportsResponse;
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastWrite + this.gapMs - performance.now();
      if (wait > 0) await sleep(wait);
      try {
        if (withResponse) await this.writeCharacteristic.writeValueWithResponse(bytes);
        else await super.write(bytes);
        this.lastWrite = performance.now();
        this.stats.writes += 1;
        this.stats.bytes += bytes.length;
        return;
      } catch (error) {
        if (!isRateError(error) || !this.isConnected) throw error;
        this.stats.rejections += 1;
        this.gapMs = Math.min(MAX_GAP_MS, Math.max(5, this.gapMs * 2));
        if (attempt >= MAX_RETRIES) {
          // Last resort: a write with response is paced by the stack itself.
          await this.writeCharacteristic.writeValueWithResponse(bytes);
          this.lastWrite = performance.now();
          this.stats.writes += 1;
          this.stats.bytes += bytes.length;
          return;
        }
        await sleep(20 * 2 ** Math.min(attempt, 4));
      }
    }
  }
}

export class BoothPrinter {
  constructor({ onStatus, onProgress, onConnectionLost } = {}) {
    this.onConnectionLost = onConnectionLost ?? (() => {});
    this.job = null;
    this.infoRead = Promise.resolve();
    this.creditWaiters = [];
    this.onStatus = onStatus ?? (() => {});
    this.onProgress = onProgress ?? (() => {});
    this.name = null;
    this.transport = new PacedBluetoothTransport();
    this.printer = new PocketPrinter(this.transport, {}, {
      onInfo: () => this.onStatus(this.status),
      onProgress: (fraction) => this.onProgress(fraction),
      onResponse: (response, bytes) => {
        if (response.kind !== 'credit') return;
        this.transport.stats.creditFrames += 1;
        this.transport.stats.credits += bytes[1];
        for (const wake of this.creditWaiters.splice(0)) wake();
        this.job?.progress();
      },
      onDisconnect: () => {
        // `name` is already cleared when we asked for the disconnection.
        const lost = this.name !== null;
        this.name = null;
        this.job?.fail('disconnected', 'connexion à l’imprimante perdue');
        this.onStatus(this.status);
        if (lost) this.onConnectionLost();
      },
    });
    this.limitCreditWait();
    this.guardJob();
    this.useProfile(storedProfile());
  }

  /** Off the standard profile, a silent printer can't stall the job for long. */
  limitCreditWait() {
    const { flow } = this.printer;
    const acquire = flow.acquire.bind(flow);
    flow.acquire = async (size) => {
      if (this.transport.profile.window) return this.waitForWindow(this.transport.profile.window);
      if (this.profileName === 'standard') return acquire(size);
      const start = performance.now();
      await acquire(size, CREDIT_TIMEOUT_MS);
      if (performance.now() - start < CREDIT_TIMEOUT_MS) return;
      const { stats } = this.transport;
      stats.creditTimeouts += 1;
      // No credit has ever arrived: the bridge doesn't relay them.
      if (stats.creditFrames === 0 && stats.creditTimeouts >= CREDIT_TIMEOUTS_BEFORE_GIVING_UP) {
        flow.enabled = false;
      }
    };
  }

  /** Writes not credited yet, in this job. */
  get inFlight() {
    const { writes, credits, forgiven } = this.stats;
    return writes - credits - forgiven;
  }

  /** Window profiles: waits until fewer than `window` writes await their credit. */
  async waitForWindow(window) {
    const { stats } = this;
    while (this.windowOn && this.inFlight >= window) {
      const credited = await new Promise((resolve) => {
        const wake = () => { clearTimeout(timer); resolve(true); };
        const timer = setTimeout(() => {
          this.creditWaiters = this.creditWaiters.filter((w) => w !== wake);
          resolve(false);
        }, WINDOW_WAIT_MS);
        this.creditWaiters.push(wake);
      });
      if (credited || stats !== this.stats) continue;
      // A lost credit must not hold the window shut for the rest of the job.
      stats.windowTimeouts += 1;
      stats.forgiven += 1;
      // None has ever arrived: the bridge doesn't relay them.
      if (stats.creditFrames === 0 && stats.windowTimeouts >= CREDIT_TIMEOUTS_BEFORE_GIVING_UP) this.windowOn = false;
    }
  }

  /** Makes every wait of the job in progress end when that job fails. */
  guardJob() {
    const { flow } = this.printer;
    const acquire = flow.acquire.bind(flow);
    flow.acquire = (size) => (this.job ? this.job.guard(acquire(size)) : acquire(size));
    const write = this.transport.write.bind(this.transport);
    this.transport.write = async (bytes) => {
      const { job } = this;
      if (!job) return write(bytes);
      if (job.error) throw job.error;
      await job.guard(write(bytes));
      this.stats.inFlightMax = Math.max(this.stats.inFlightMax, this.inFlight);
      // A frozen printer can still confirm writes: once it has sent credits,
      // only new ones prove that it is working.
      if (this.stats.creditFrames === 0) job.progress();
    };
  }

  useProfile(name) {
    this.profileName = name;
    this.transport.useProfile(PRINT_PROFILES[name]);
  }

  get stats() {
    return this.transport.stats;
  }

  get supportsResponse() {
    return this.transport.supportsResponse;
  }

  static get isSupported() {
    return WebBluetoothTransport.isSupported;
  }

  get isConnected() {
    return this.printer.isConnected;
  }

  get status() {
    return {
      connected: this.isConnected,
      name: this.name,
      battery: this.printer.info.battery,
    };
  }

  /** Must be called from a user gesture (opens Chrome's device chooser). */
  async connect() {
    const device = await this.printer.connect();
    this.name = device.name;
    this.onStatus(this.status);
    // Battery and firmware arrive asynchronously through onInfo.
    this.infoRead = this.printer.readDeviceInformation().catch((error) => console.warn('Device info failed', error));
    return device;
  }

  async disconnect() {
    this.name = null;
    if (this.isConnected) await this.printer.disconnect();
  }

  async print(bitmap, density) {
    // The chunk size is read when the job starts, so choose the fallback here.
    if (this.transport.profile.response && !this.supportsResponse) this.useProfile('paced100');
    this.printer.flow.enabled = true;
    this.transport.stats = newStats();
    this.windowOn = true;
    const job = new PrintJob();
    this.job = job;
    try {
      // Right after connecting, the information commands are still being sent:
      // they must not land in the middle of the ticket.
      await job.guard(this.infoRead);
      await this.printer.printBitmap(bitmap, { density, trailingFeedDots: 100 });
    } catch (error) {
      console.warn('Print interrupted', error?.code ?? error, this.stats);
      // Forget the abandoned credit waits, so they can't take credits from the next job.
      const { flow } = this.printer;
      flow.credits = 0;
      for (const wake of flow.waiters.splice(0)) wake();
      // Half a ticket was sent: start again from a fresh connection.
      if (error?.code === 'stalled') this.disconnect().catch(() => {});
      throw error;
    } finally {
      job.end();
      this.job = null;
    }
  }
}
