import pino from 'pino';
import path from 'path';

interface LoggerOptions {
  level?: string;
  logDir?: string;
  logFile?: string;
}

export function createLogger(options: LoggerOptions = {}): pino.Logger {
  const { level = 'info', logDir = 'logs', logFile = 'daemon.log' } = options;

  const logPath = path.join(logDir, logFile);

  const fileDest = pino.destination({ dest: logPath, mkdir: true });

  const streams = [
    { stream: process.stdout },
    { stream: fileDest },
  ];

  return pino({ level }, pino.multistream(streams));
}
