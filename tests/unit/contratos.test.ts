import { describe, expect, it } from 'vitest';
import {
  MensagemInvalidaError,
  chaveDeVideoValida,
  chaveDoZip,
  lerVideoEnviado,
} from '../../src/domain/mensageria/contratos';
import { VIDEO_ID, videoEnviado } from '../support/mensagens';

/**
 * Cópia da regra da API (`chaveZipPertenceAoVideo` em src/domain/videos/video.ts
 * da fiapx-video-api). Se o worker gerar uma chave que a API recusa, o resultado
 * vai para a DLQ do lado de lá: este teste pega isso antes.
 */
function chaveZipPertenceAoVideo(videoId: string, chave: string): boolean {
  if (!videoId || chave.length > 1024 || !chave.startsWith('zips/')) return false;
  const segmentos = chave.slice('zips/'.length).split('/');
  const invalido = (s: string) => !/^[A-Za-z0-9._-]+$/.test(s) || s === '.' || s === '..';
  if (segmentos.some(invalido)) return false;
  const arquivo = segmentos.at(-1) ?? '';
  if (!arquivo.toLowerCase().endsWith('.zip')) return false;
  return arquivo === `${videoId}.zip` || segmentos.slice(0, -1).includes(videoId);
}

describe('contratos com a fiapx-video-api', () => {
  it('a chave do zip é aceita pela regra de posse da API', () => {
    expect(chaveDoZip(VIDEO_ID)).toBe(`zips/${VIDEO_ID}/frames.zip`);
    expect(chaveZipPertenceAoVideo(VIDEO_ID, chaveDoZip(VIDEO_ID))).toBe(true);
  });

  it('lê um video.enviado como a API publica', () => {
    expect(lerVideoEnviado(videoEnviado())).toEqual(videoEnviado());
  });

  it.each([
    ['sem dados', { ...videoEnviado(), dados: undefined }],
    ['tipo errado', { ...videoEnviado(), tipo: 'video.processado' }],
    ['versão nova', { ...videoEnviado(), versao: 2 }],
    ['videoId que não é UUID', { ...videoEnviado(), videoId: 'abc' }],
    ['texto solto', 'oi'],
  ])('recusa mensagem fora do contrato: %s', (_nome, bruto) => {
    expect(() => lerVideoEnviado(bruto)).toThrow(MensagemInvalidaError);
  });

  it('recusa chave de vídeo fora de videos/ (o worker não lê outros prefixos)', () => {
    const msg = videoEnviado();
    const outra = { ...msg, dados: { ...msg.dados, chaveVideo: `zips/${VIDEO_ID}/frames.zip` } };
    expect(() => lerVideoEnviado(outra)).toThrow(/chaveVideo/);
  });

  it.each([
    ['videos/u1/v1/a.mp4', true],
    ['videos/auth0:abc/v1/a.mp4', true],
    ['videos/u1/../../segredo', false],
    ['videos/u1//a.mp4', false],
    ['videos/a.mp4', false],
    ['videos/u1/v1/a b.mp4', false],
    ['zips/u1/v1/a.mp4', false],
    [`videos/${'x'.repeat(1100)}/a.mp4`, false],
  ])('chaveDeVideoValida(%j) = %j', (chave, esperado) => {
    expect(chaveDeVideoValida(chave)).toBe(esperado);
  });
});
