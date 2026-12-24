import pino from 'pino';
import { redact } from './redact.ts';

export const log = pino({
  level: process.env.WALQUOR_LOG_LEVEL || 'info',
  base: { service: 'walquor' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'password',
      'secret',
      'token',
      '*.password',
      '*.secret',
      '*.token',
      'req.headers.authorization',
      'req.headers.cookie',
    ],
    censor: '[redacted]',
  },
  hooks: {
    // Every serialized line passes the same scrubber, whatever produced it.
    streamWrite: (line: string) => redact(line),
  },
});
export type Logger = typeof log;
