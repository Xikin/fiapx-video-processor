import { describe, expect, it } from 'vitest';
import { FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS, carregarEnv } from '../../src/config/env';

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

  it('variável opcional vazia conta como ausente (ConfigMap com S3_ENDPOINT: "")', () => {
    const env = carregarEnv({
      ...MINIMO,
      S3_ENDPOINT: '',
      S3_CONTA_DONA: '',
      MENSAGERIA_REMETENTE_API: '',
    });
    expect(env.S3_ENDPOINT).toBeUndefined();
    expect(env.S3_CONTA_DONA).toBeUndefined();
    expect(env.MENSAGERIA_REMETENTE_API).toBeUndefined();
  });

  it('limite de resolução padrão é 4K', () => {
    expect(carregarEnv(MINIMO).VIDEO_PIXELS_MAXIMO).toBe(3840 * 2160);
  });

  it.each(['123', '1234567890123', 'abcdefghijkl'])('recusa S3_CONTA_DONA %j', (conta) => {
    expect(() => carregarEnv({ ...MINIMO, S3_CONTA_DONA: conta })).toThrow(/S3_CONTA_DONA/);
  });

  describe('prazos', () => {
    it('os padrões se encaixam: ffmpeg < prazo total < consumer_timeout - folga', () => {
      const env = carregarEnv(MINIMO);
      expect(env.PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS).toBeLessThan(
        env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS,
      );
      expect(env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS).toBeLessThanOrEqual(
        env.MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS - FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS,
      );
    });

    it('recusa prazo total que não sobra tempo para o download e o envio', () => {
      expect(() =>
        carregarEnv({
          ...MINIMO,
          PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS: '900',
          PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: '900',
        }),
      ).toThrow(/PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: precisa ser maior/);
    });

    it('recusa prazo total que encosta no consumer_timeout do broker', () => {
      expect(() =>
        carregarEnv({
          ...MINIMO,
          PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: '1790',
          MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS: '1800',
        }),
      ).toThrow(/PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: precisa ser no máximo 1740/);
    });

    it('acompanha um consumer_timeout maior configurado no broker', () => {
      const env = carregarEnv({
        ...MINIMO,
        PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS: '3000',
        PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: '3400',
        MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS: '3600',
      });
      expect(env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS).toBe(3400);
    });
  });

  it.each([
    ['', undefined],
    ['4', 4],
  ])('FFMPEG_THREADS=%j → %j', (valor, esperado) => {
    expect(carregarEnv({ ...MINIMO, FFMPEG_THREADS: valor }).FFMPEG_THREADS).toBe(esperado);
  });

  it.each(['0', '65', '1.5'])('recusa FFMPEG_THREADS=%j', (valor) => {
    expect(() => carregarEnv({ ...MINIMO, FFMPEG_THREADS: valor })).toThrow(/FFMPEG_THREADS/);
  });

  describe('TLS em produção', () => {
    const PRODUCAO = {
      NODE_ENV: 'production',
      RABBITMQ_URL: 'amqps://worker:s@rabbit:5671',
      S3_BUCKET: 'b',
    };

    it('aceita amqps:// e S3 da AWS (sem endpoint) ou https', () => {
      expect(() => carregarEnv(PRODUCAO)).not.toThrow();
      expect(() => carregarEnv({ ...PRODUCAO, S3_ENDPOINT: 'https://s3.local' })).not.toThrow();
    });

    it('recusa amqp:// e endpoint http, listando os dois', () => {
      const erro = (() => {
        try {
          carregarEnv({
            ...PRODUCAO,
            RABBITMQ_URL: 'amqp://worker:s@rabbit',
            S3_ENDPOINT: 'http://s3.local',
          });
        } catch (e) {
          return (e as Error).message;
        }
      })();
      expect(erro).toMatch(/RABBITMQ_URL: em produção use amqps/);
      expect(erro).toMatch(/S3_ENDPOINT: em produção use https/);
    });

    it('a recusa não depende de maiúsculas no esquema da URL', () => {
      expect(() => carregarEnv({ ...PRODUCAO, RABBITMQ_URL: 'AMQP://rabbit' })).toThrow(
        /RABBITMQ_URL/,
      );
    });

    it('PERMITIR_CONEXAO_SEM_TLS libera o ambiente local (Compose)', () => {
      const env = carregarEnv({
        ...PRODUCAO,
        RABBITMQ_URL: 'amqp://rabbit',
        S3_ENDPOINT: 'http://localstack:4566',
        PERMITIR_CONEXAO_SEM_TLS: 'true',
      });
      expect(env.PERMITIR_CONEXAO_SEM_TLS).toBe(true);
    });

    it('fora de produção não exige TLS', () => {
      expect(() => carregarEnv({ ...MINIMO, S3_ENDPOINT: 'http://localhost:4566' })).not.toThrow();
    });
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
