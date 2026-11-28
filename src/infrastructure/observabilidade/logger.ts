import pino from 'pino';
import type { Logger } from '../../domain/portas/logger';

/** Logs em JSON no stdout, no mesmo formato da API (pino), prontos para o New Relic. */
export function criarLogger(nivel: string): Logger {
  return pino({
    level: nivel,
    base: { service: 'fiapx-video-processor' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (rotulo) => ({ level: rotulo }) },
  });
}
