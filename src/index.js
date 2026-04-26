'use strict';

const { createLogger } = require('./logger');
const { initDb } = require('./db');
const { NfcReader } = require('./nfc-reader');

const logger = createLogger();

const { db, insertStmt } = initDb();

const reader = new NfcReader({
  onUid: (uid) => {
    insertStmt.run(uid, new Date().toISOString());
    logger.info({ uid }, 'Attendance recorded');
  },
  logger,
});

function shutdown(signal) {
  logger.info({ signal }, 'Shutting down');
  reader.stop();
  db.close();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

reader.start();
logger.info('NFC attendance daemon started');
