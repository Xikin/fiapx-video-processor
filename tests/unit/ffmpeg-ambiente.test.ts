import { describe, expect, it } from 'vitest';
import { ambienteDoFfmpeg } from '../../src/infrastructure/frames/ffmpeg-extrator';

describe('ambienteDoFfmpeg', () => {
  it('passa só o necessário para achar o binário e nenhuma credencial', () => {
    const ambiente = ambienteDoFfmpeg({
      PATH: '/usr/local/bin:/usr/bin',
      RABBITMQ_URL: 'amqps://worker:segredo@rabbit',
      AWS_ACCESS_KEY_ID: 'AKIA...',
      AWS_SECRET_ACCESS_KEY: 'segredo',
      AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/token',
      NODE_OPTIONS: '--require /tmp/x.js',
      LD_PRELOAD: '/tmp/x.so',
    });
    expect(ambiente).toEqual({ PATH: '/usr/local/bin:/usr/bin' });
  });

  it('no Windows mantém Path e SystemRoot com a grafia original', () => {
    const ambiente = ambienteDoFfmpeg({
      Path: 'C:\\bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\t',
    });
    expect(ambiente).toEqual({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows' });
  });

  it('ambiente vazio continua vazio (o binário então precisa de caminho absoluto)', () => {
    expect(ambienteDoFfmpeg({})).toEqual({});
  });
});
