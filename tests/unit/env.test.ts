import { describe, expect, it } from 'vitest';
import { carregarEnv } from '../../src/config/env';

const MINIMO = { RABBITMQ_URL: 'amqp://localhost', S3_BUCKET: 'b' };

describe('carregarEnv', () => {
  it('aplica os padrões', () => {
    const env = carregarEnv(MINIMO);
    expect(env).toMatchObject({
      WORKER_CONCORRENCIA: 1,
      FRAMES_POR_SEGUNDO: 1,
      FFMPEG_PATH: 'ffmpeg',
      S3_FORCE_PATH_STYLE: false,
      MENSAGERIA_MAX_TENTATIVAS: 3,
      PORTA_SAUDE: 3001,
    });
  });

  it('converte texto em número e booleano', () => {
    const env = carregarEnv({ ...MINIMO, FRAMES_POR_SEGUNDO: '0.5', S3_FORCE_PATH_STYLE: 'true' });
    expect(env.FRAMES_POR_SEGUNDO).toBe(0.5);
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it('lista todos os problemas de uma vez', () => {
    const erro = (() => {
      try {
        carregarEnv({ WORKER_CONCORRENCIA: '50' });
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(erro).toContain('RABBITMQ_URL');
    expect(erro).toContain('S3_BUCKET');
    expect(erro).toContain('WORKER_CONCORRENCIA');
  });
});
