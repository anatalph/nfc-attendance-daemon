'use strict';

const { createLogger } = require('../src/logger');
const fs = require('fs');
const path = require('path');
const os = require('os');

describe('createLogger', () => {
  test('returns a valid pino logger instance', () => {
    const logger = createLogger();
    expect(logger).toBeDefined();
    expect(typeof logger.info).toBe('function');
    expect(typeof logger.warn).toBe('function');
    expect(typeof logger.error).toBe('function');
    expect(typeof logger.debug).toBe('function');
  });

  test('default level is info', () => {
    const logger = createLogger();
    expect(logger.level).toBe('info');
  });

  test('accepts custom level option', () => {
    const logger = createLogger({ level: 'debug' });
    expect(logger.level).toBe('debug');
  });

  test('writes log output to a file', (done) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfc-logger-test-'));
    const logFile = path.join(tmpDir, 'test.log');

    const logger = createLogger({ logDir: tmpDir, logFile: 'test.log' });
    logger.info('test-attendance-message');

    setTimeout(() => {
      expect(fs.existsSync(logFile)).toBe(true);
      const content = fs.readFileSync(logFile, 'utf8');
      expect(content).toContain('test-attendance-message');

      fs.rmSync(tmpDir, { recursive: true, force: true });
      done();
    }, 500);
  });
});