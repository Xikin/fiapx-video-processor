import { describe, expect, it } from 'vitest';
import { criarLogger } from '../../src/infrastructure/observabilidade/logger';

describe('criarLogger', () => {
  it('cria um logger pino com nível configurável', () => {
    const logger = criarLogger('silent') as ReturnType<typeof criarLogger> & { level: string };
    expect(logger.level).toBe('silent');
    expect(() => logger.info({ evento: 'teste' }, 'ok')).not.toThrow();
  });

  it('oculta credenciais que entrem por engano num registro', () => {
    const linhas: string[] = [];
    const logger = criarLogger('info', { write: (linha: string) => void linhas.push(linha) });

    logger.info(
      {
        evento: 'teste',
        url: 'amqps://worker:segredo@rabbit',
        conexao: { RABBITMQ_URL: 'amqps://worker:segredo@rabbit', password: 'segredo' },
        requisicao: { headers: { authorization: 'Bearer segredo' } },
        videoId: 'v-1',
      },
      'ok',
    );

    expect(linhas).toHaveLength(1);
    expect(linhas[0]).not.toContain('segredo');
    const registro = JSON.parse(linhas[0]!);
    expect(registro.url).toBe('[oculto]');
    expect(registro.conexao).toEqual({ RABBITMQ_URL: '[oculto]', password: '[oculto]' });
    expect(registro.requisicao.headers.authorization).toBe('[oculto]');
    expect(registro.videoId).toBe('v-1'); // o resto continua no log
  });
});
