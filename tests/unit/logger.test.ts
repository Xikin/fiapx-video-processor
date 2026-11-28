import { describe, expect, it } from 'vitest';
import { criarLogger } from '../../src/infrastructure/observabilidade/logger';

describe('criarLogger', () => {
  it('cria um logger pino com nível configurável', () => {
    const logger = criarLogger('silent') as ReturnType<typeof criarLogger> & { level: string };
    expect(logger.level).toBe('silent');
    expect(() => logger.info({ evento: 'teste' }, 'ok')).not.toThrow();
  });
});
