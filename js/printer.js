// Thin wrapper around PocketPrinter5890 for the booth: one printer, one job at a time.

import { PocketPrinter, WebBluetoothTransport } from '../vendor/pocketprinter5890/index.js';

// iPadOS reports itself as a Mac, hence the touch check.
export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// How the job is written to the printer. On iOS, CoreBluetooth can silently
// drop a write without response when its queue is full, and a lost chunk
// shifts every raster band after it. A write with response is confirmed by the
// printer, so it can't get lost. print-test.html compares these on a real device.
export const PRINT_PROFILES = {
  standard: { label: 'Sans réponse, 180 octets (Android)', response: false, chunk: 180, gapMs: 0 },
  response180: { label: 'Avec réponse, 180 octets', response: true, chunk: 180, gapMs: 0 },
  response100: { label: 'Avec réponse, 100 octets', response: true, chunk: 100, gapMs: 0 },
  response20: { label: 'Avec réponse, 20 octets', response: true, chunk: 20, gapMs: 0 },
  paced100: { label: 'Sans réponse, 100 octets, 30 ms', response: false, chunk: 100, gapMs: 30 },
  paced20: { label: 'Sans réponse, 20 octets, 15 ms', response: false, chunk: 20, gapMs: 15 },
};

const PROFILE_KEY = 'pocketbooth.printProfile';

/** The profile picked in print-test.html, else the default for this device. */
function storedProfile() {
  try {
    const name = localStorage.getItem(PROFILE_KEY);
    if (name in PRINT_PROFILES) return name;
  } catch {
    // Storage disabled: use the default.
  }
  return isIOS() ? 'response180' : 'standard';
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

function isRateError(error) {
  return /rate|exceed|busy|in progress|queue/i.test(String(error?.message ?? error));
}

const newStats = () => ({ writes: 0, bytes: 0, rejections: 0, creditFrames: 0, creditTimeouts: 0 });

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
  constructor({ onStatus, onProgress } = {}) {
    this.onStatus = onStatus ?? (() => {});
    this.onProgress = onProgress ?? (() => {});
    this.name = null;
    this.transport = new PacedBluetoothTransport();
    this.printer = new PocketPrinter(this.transport, {}, {
      onInfo: () => this.onStatus(this.status),
      onProgress: (fraction) => this.onProgress(fraction),
      onResponse: (response) => {
        if (response.kind === 'credit') this.transport.stats.creditFrames += 1;
      },
      onDisconnect: () => {
        this.name = null;
        this.onStatus(this.status);
      },
    });
    this.limitCreditWait();
    this.useProfile(storedProfile());
  }

  /** Off the standard profile, a silent printer can't stall the job for long. */
  limitCreditWait() {
    const { flow } = this.printer;
    const acquire = flow.acquire.bind(flow);
    flow.acquire = async (size) => {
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
    this.printer.readDeviceInformation().catch((error) => console.warn('Device info failed', error));
    return device;
  }

  async disconnect() {
    if (this.isConnected) await this.printer.disconnect();
  }

  async print(bitmap, density) {
    // The chunk size is read when the job starts, so choose the fallback here.
    if (this.transport.profile.response && !this.supportsResponse) this.useProfile('paced100');
    this.printer.flow.enabled = true;
    this.transport.stats = newStats();
    await this.printer.printBitmap(bitmap, { density, trailingFeedDots: 100 });
  }
}
