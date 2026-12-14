import { NfcReader } from '../src/nfc-reader';

const mockDevicesInstance = {
  on: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
};

jest.mock('smartcard', () => ({
  Devices: jest.fn(() => mockDevicesInstance),
}));

function getListeners(eventName: string): Function[] {
  const calls = mockDevicesInstance.on.mock.calls.filter(
    (c: [string]) => c[0] === eventName
  );
  return calls.map((c: [string, Function]) => c[1]);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('NfcReader', () => {
  function createReader(opts: { onUid?: jest.Mock; logger?: { info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock } } = {}) {
    const onUid = opts.onUid || jest.fn();
    const logger = opts.logger || {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };
    const reader = new NfcReader({ onUid, logger });
    return { reader, onUid, logger };
  }

  describe('event listener attachment', () => {
    test('attaches listeners exactly once in constructor', () => {
      createReader();
      const events = [
        'reader-attached',
        'reader-detached',
        'error',
        'card-inserted',
        'card-removed',
      ];
      for (const evt of events) {
        const listeners = getListeners(evt);
        expect(listeners.length).toBe(1);
      }
    });

    test('calls Devices constructor once', () => {
      createReader();
      const { Devices } = require('smartcard');
      expect(Devices).toHaveBeenCalledTimes(1);
    });
  });

  describe('APDU parsing', () => {
    test('valid response [0xA1, 0xB2, 0x90, 0x00] yields UID "A1B2"', async () => {
      const { reader, onUid } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(Buffer.from([0xa1, 0xb2, 0x90, 0x00])),
      };

      const handler = getListeners('card-inserted')[0] as Function;
      await handler({ card });

      expect(onUid).toHaveBeenCalledTimes(1);
      expect(onUid).toHaveBeenCalledWith('A1B2');
    });

    test('invalid SW1/SW2 is skipped and onUid is not called', async () => {
      const { reader, onUid, logger } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(Buffer.from([0xa1, 0xb2, 0x61, 0x82])),
      };

      const handler = getListeners('card-inserted')[0] as Function;
      await handler({ card });

      expect(onUid).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ sw1: 0x61, sw2: 0x82 }),
        'Unexpected APDU status bytes'
      );
    });

    test('response shorter than 2 bytes is skipped', async () => {
      const { reader, onUid } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(Buffer.from([0x90])),
      };

      const handler = getListeners('card-inserted')[0] as Function;
      await handler({ card });

      expect(onUid).not.toHaveBeenCalled();
    });

    test('empty UID after stripping SW bytes is skipped', async () => {
      const { reader, onUid } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(Buffer.from([0x90, 0x00])),
      };

      const handler = getListeners('card-inserted')[0] as Function;
      await handler({ card });

      expect(onUid).not.toHaveBeenCalled();
    });
  });

  describe('dedup cache', () => {
    test('same UID within 3s is suppressed', async () => {
      const { reader, onUid } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(
          Buffer.from([0xa1, 0xb2, 0x90, 0x00])
        ),
      };

      const handler = getListeners('card-inserted')[0] as Function;

      await handler({ card });
      expect(onUid).toHaveBeenCalledTimes(1);

      await handler({ card });
      expect(onUid).toHaveBeenCalledTimes(1);
    });

    test('same UID after 3s is allowed', async () => {
      const { reader, onUid } = createReader();

      const card = {
        transmit: jest.fn().mockResolvedValue(
          Buffer.from([0xa1, 0xb2, 0x90, 0x00])
        ),
      };

      const handler = getListeners('card-inserted')[0] as Function;

      await handler({ card });
      expect(onUid).toHaveBeenCalledTimes(1);

      const realNow = Date.now;
      jest.spyOn(Date, 'now').mockReturnValue(realNow() + 3001);

      await handler({ card });
      expect(onUid).toHaveBeenCalledTimes(2);

      jest.restoreAllMocks();
    });

    test('different UIDs are both allowed within 3s', async () => {
      const { reader, onUid } = createReader();

      const cardA = {
        transmit: jest.fn().mockResolvedValue(
          Buffer.from([0xa1, 0xb2, 0x90, 0x00])
        ),
      };
      const cardB = {
        transmit: jest.fn().mockResolvedValue(
          Buffer.from([0xc3, 0xd4, 0x90, 0x00])
        ),
      };

      const handler = getListeners('card-inserted')[0] as Function;

      await handler({ card: cardA });
      await handler({ card: cardB });

      expect(onUid).toHaveBeenCalledTimes(2);
      expect(onUid).toHaveBeenCalledWith('A1B2');
      expect(onUid).toHaveBeenCalledWith('C3D4');
    });
  });

  describe('graceful disconnects', () => {
    test('reader-detached event does not throw', () => {
      const { logger } = createReader();
      const handler = getListeners('reader-detached')[0] as Function;

      expect(() => handler({ name: 'ACR155U' })).not.toThrow();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reader: 'ACR155U' }),
        'Reader detached'
      );
    });

    test('error event does not throw', () => {
      const { logger } = createReader();
      const handler = getListeners('error')[0] as Function;

      expect(() => handler(new Error('PC/SC service down'))).not.toThrow();
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        'Smartcard error'
      );
    });

    test('card.transmit failure is caught and does not crash', async () => {
      const { onUid, logger } = createReader();

      const card = {
        transmit: jest.fn().mockRejectedValue(new Error('Transmit failed')),
      };

      const handler = getListeners('card-inserted')[0] as Function;
      await handler({ card });

      expect(onUid).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        'Card transmit failed'
      );
    });
  });

  describe('start() and stop()', () => {
    test('start() calls devices.start()', () => {
      const { reader } = createReader();
      reader.start();
      expect(mockDevicesInstance.start).toHaveBeenCalledTimes(1);
    });

    test('stop() calls devices.stop()', () => {
      const { reader } = createReader();
      reader.stop();
      expect(mockDevicesInstance.stop).toHaveBeenCalledTimes(1);
    });
  });

  describe('logging', () => {
    test('reader-attached logs info', () => {
      const { logger } = createReader();
      const handler = getListeners('reader-attached')[0] as Function;
      handler({ name: 'ACR155U' });
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ reader: 'ACR155U' }),
        'Reader attached'
      );
    });

    test('card-removed logs debug', () => {
      const { logger } = createReader();
      const handler = getListeners('card-removed')[0] as Function;
      handler({ reader: { name: 'ACR155U' } });
      expect(logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ reader: 'ACR155U' }),
        'Card removed'
      );
    });
  });

  describe('constructor validation', () => {
    test('throws if onUid is not provided', () => {
      expect(() => new NfcReader({ onUid: undefined as unknown as (uid: string) => void })).toThrow(TypeError);
    });
  });
});
