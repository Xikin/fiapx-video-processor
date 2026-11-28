import pino, { type DestinationStream, type LoggerOptions } from 'pino';
import type { Logger } from '../../domain/portas/logger';

/**
 * Campos que nunca devem chegar ao log (e daí ao New Relic), caso algum dia
 * entrem num registro: URLs com senha, cabeçalhos de autenticação e as
 * variáveis com credenciais. `*.campo` cobre um nível de aninhamento.
 * Proteção extra: hoje o código só registra mensagens de erro, não esses objetos.
 */
export const CAMPOS_OCULTOS = [
  'url',
  '*.url',
  'senha',
  '*.senha',
  'password',
  '*.password',
  'authorization',
  '*.authorization',
  'headers.authorization',
  '*.headers.authorization',
  'RABBITMQ_URL',
  '*.RABBITMQ_URL',
  'AWS_SECRET_ACCESS_KEY',
  '*.AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  '*.AWS_SESSION_TOKEN',
];

/**
 * Logs em JSON no stdout, no mesmo formato da API (pino), prontos para o New Relic.
 * `destino` existe para os testes lerem o que foi escrito; em produção fica o stdout.
 */
export function criarLogger(nivel: string, destino?: DestinationStream): Logger {
  const opcoes: LoggerOptions = {
    level: nivel,
    base: { service: 'fiapx-video-processor' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (rotulo) => ({ level: rotulo }) },
    // O pino compila os caminhos uma vez: o custo por registro é pequeno.
    redact: { paths: CAMPOS_OCULTOS, censor: '[oculto]' },
  };
  return destino ? pino(opcoes, destino) : pino(opcoes);
}
