import { Devices } from 'smartcard';

type Logger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
};

interface NfcReaderOptions {
  onUid: (uid: string) => void;
  logger?: Logger;
  devices?: Devices;
}

const DEDUP_TTL_MS = 3000;
const APDU_GET_UID = Buffer.from([0xff, 0xca, 0x00, 0x00, 0x00]);

const NOOP_DEVICES = {
  on: () => {},
  start: () => {},
  stop: () => {},
} as unknown as Pick<Devices, 'on' | 'start' | 'stop'>;

export class NfcReader {
  private _onUid: (uid: string) => void;
  private _log: Logger;
  private _devices: Pick<Devices, 'on' | 'start' | 'stop'>;
  private _dedupCache = new Map<string, number>();

  constructor({ onUid, logger, devices }: NfcReaderOptions) {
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

    this._devices.on('reader-attached', (reader: { name: string }) => {
      this._log.info({ reader: reader.name }, 'Reader attached');
    });

    this._devices.on('reader-detached', (reader: { name: string }) => {
      this._log.warn({ reader: reader.name }, 'Reader detached');
    });

    this._devices.on('error', (err: Error) => {
      this._log.error({ err }, 'Smartcard error');
    });

    this._devices.on('card-inserted', (event: { card: { transmit: (buf: Buffer) => Promise<Buffer> }; reader?: { name: string } }) => {
      this._handleCardInserted(event).catch((err: Error) => {
        this._log.error({ err }, 'Unhandled error in card-inserted handler');
      });
    });

    this._devices.on('card-removed', (event: { reader?: { name: string } }) => {
      this._log.debug({ reader: event.reader?.name }, 'Card removed');
    });
  }

  async _handleCardInserted(event: { card: { transmit: (buf: Buffer) => Promise<Buffer> } }): Promise<void> {
    const { card } = event;
    let response: Buffer;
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

    const sw1 = response[response.length - 2];
    const sw2 = response[response.length - 1];
    if (sw1 !== 0x90 || sw2 !== 0x00) {
      this._log.warn({ sw1, sw2 }, 'Unexpected APDU status bytes');
      return;
    }

    const uid = response.subarray(0, -2).toString('hex').toUpperCase();
    if (!uid) {
      this._log.warn('Empty UID extracted from APDU response');
      return;
    }

    const now = Date.now();
    const lastSeen = this._dedupCache.get(uid);
    if (lastSeen !== undefined && now - lastSeen < DEDUP_TTL_MS) {
      this._log.debug({ uid }, 'Duplicate tap within TTL, skipping');
      return;
    }

    this._dedupCache.set(uid, now);
    this._onUid(uid);
  }

  start(): void {
    this._devices.start();
  }

  stop(): void {
    this._devices.stop();
  }
}
