'use strict';

const { Devices } = require('smartcard');

const DEDUP_TTL_MS = 3000;
const APDU_GET_UID = Buffer.from([0xff, 0xca, 0x00, 0x00, 0x00]);

const NOOP_DEVICES = {
  on: () => {},
  start: () => {},
  stop: () => {},
};

class NfcReader {
  /**
   * @param {object} options
   * @param {function(string): void} options.onUid - Callback invoked with uppercase hex UID
   * @param {object} [options.logger] - Pino-compatible logger (falls back to console)
   * @param {Devices} [options.devices] - Injected Devices instance (for testing)
   */
  constructor({ onUid, logger, devices } = {}) {
    if (typeof onUid !== 'function') {
      throw new TypeError('onUid callback is required');
    }

    this._onUid = onUid;
    this._log = logger || {
      info: (...args) => console.info('[INFO]', ...args),
      warn: (...args) => console.warn('[WARN]', ...args),
      error: (...args) => console.error('[ERROR]', ...args),
      debug: (...args) => console.debug('[DEBUG]', ...args),
    };

    try {
      this._devices = devices || new Devices();
    } catch (err) {
      this._log.error({ err }, 'Failed to initialize smartcard Devices (pcscd may not be running)');
      this._devices = NOOP_DEVICES;
    }
    this._dedupCache = new Map();

    // Attach ALL event listeners ONCE in constructor (hardware-robustness rule #3)
    this._devices.on('reader-attached', (reader) => {
      this._log.info({ reader: reader.name }, 'Reader attached');
    });

    this._devices.on('reader-detached', (reader) => {
      this._log.warn({ reader: reader.name }, 'Reader detached');
    });

    this._devices.on('error', (err) => {
      this._log.error({ err }, 'Smartcard error');
    });

    this._devices.on('card-inserted', (event) => {
      this._handleCardInserted(event).catch((err) => {
        this._log.error({ err }, 'Unhandled error in card-inserted handler');
      });
    });

    this._devices.on('card-removed', (event) => {
      this._log.debug({ reader: event.reader?.name }, 'Card removed');
    });
  }

  /**
   * Async handler for card-inserted events.
   * Wraps card.transmit() in try/catch (hardware-robustness rule #2).
   * Implements 3s TTL dedup cache (PRD §3.3).
   */
  async _handleCardInserted(event) {
    const { card } = event;
    let response;
    try {
      response = await card.transmit(APDU_GET_UID);
    } catch (err) {
      this._log.error({ err }, 'Card transmit failed');
      return;
    }

    if (!response || response.length < 2) {
      this._log.warn({ response }, 'APDU response too short');
      return;
    }

    // Check SW1 SW2 for success (0x90 0x00)
    const sw1 = response[response.length - 2];
    const sw2 = response[response.length - 1];
    if (sw1 !== 0x90 || sw2 !== 0x00) {
      this._log.warn({ sw1, sw2 }, 'Unexpected APDU status bytes');
      return;
    }

    const uid = response.slice(0, -2).toString('hex').toUpperCase();
    if (!uid) {
      this._log.warn('Empty UID extracted from APDU response');
      return;
    }

    // Deduplication: skip if same UID seen within 3 seconds
    const now = Date.now();
    const lastSeen = this._dedupCache.get(uid);
    if (lastSeen !== undefined && now - lastSeen < DEDUP_TTL_MS) {
      this._log.debug({ uid }, 'Duplicate tap within TTL, skipping');
      return;
    }

    this._dedupCache.set(uid, now);
    this._onUid(uid);
  }

  start() {
    this._devices.start();
  }

  stop() {
    this._devices.stop();
  }
}

module.exports = { NfcReader };