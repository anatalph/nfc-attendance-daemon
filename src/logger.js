'use strict';

const pino = require('pino');
const path = require('path');

/**
 * Create a pino logger that writes to both stdout and a log file.
 *
 * @param {object} [options]
 * @param {string} [options.level='info']  - Log level (trace, debug, info, warn, error, fatal)
 * @param {string} [options.logDir='logs'] - Directory for the log file
 * @param {string} [options.logFile='daemon.log'] - Log file name
 * @returns {pino.Logger} Pino logger instance
 */
function createLogger(options = {}) {
  const { level = 'info', logDir = 'logs', logFile = 'daemon.log' } = options;

  const logPath = path.join(logDir, logFile);

  const fileDest = pino.destination({ dest: logPath, mkdir: true });

  const streams = [
    { stream: process.stdout },
    { stream: fileDest },
  ];

  return pino({ level }, pino.multistream(streams));
}

module.exports = { createLogger };