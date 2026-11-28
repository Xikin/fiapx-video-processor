import { describe, expect, it } from 'vitest';
import {
  MensagemInvalidaError,
  chaveDeVideoValida,
  chaveDoZip,
  chavePertenceAoVideo,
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
    ['de outro usuário', `videos/usuario-2/${VIDEO_ID}/ferias.mp4`],
    ['de outro vídeo', 'videos/usuario-1/33333333-3333-4333-8333-333333333333/ferias.mp4'],
    ['com o usuário e o vídeo trocados de lugar', `videos/${VIDEO_ID}/usuario-1/ferias.mp4`],
  ])('recusa chave de vídeo %s (os frames iriam para o dono do videoId)', (_nome, chaveVideo) => {
    const msg = videoEnviado();
    const alheia = { ...msg, dados: { ...msg.dados, chaveVideo } };
    expect(() => lerVideoEnviado(alheia)).toThrow(/não pertence/);
  });

  it('recusa chave de vídeo com o id em maiúsculas (comparação exata)', () => {
    // O VIDEO_ID padrão só tem dígitos; este tem letras, para a caixa fazer diferença.
    const videoId = 'abcdef12-3456-4789-8abc-def012345678';
    const msg = videoEnviado({ videoId });
    const chaveVideo = `videos/usuario-1/${videoId.toUpperCase()}/ferias.mp4`;
    expect(() => lerVideoEnviado({ ...msg, dados: { ...msg.dados, chaveVideo } })).toThrow(
      /não pertence/,
    );
  });

  it.each([
    [`videos/usuario-1/${VIDEO_ID}/ferias.mp4`, 'usuario-1', VIDEO_ID, true],
    [`videos/usuario-1/${VIDEO_ID}/sub/ferias.mp4`, 'usuario-1', VIDEO_ID, true],
    [`videos/usuario-1/${VIDEO_ID}/ferias.mp4`, 'usuario-10', VIDEO_ID, false],
    [`videos/usuario-10/${VIDEO_ID}/ferias.mp4`, 'usuario-1', VIDEO_ID, false],
  ])('chavePertenceAoVideo(%j, %j, ...) = %j', (chave, usuarioId, videoId, esperado) => {
    expect(chavePertenceAoVideo(chave, usuarioId, videoId)).toBe(esperado);
  });

  it.each([
    ['videos/u1/v1/a.mp4', true],
    ['videos/auth0:abc/v1/a.mp4', true],
    ['videos/u1/../../segredo', false],
    ['videos/u1//a.mp4', false],
    ['videos/a.mp4', false],
    // Nome do arquivo como o usuário enviou: espaços, acentos e parênteses são aceitos.
    ['videos/u1/v1/a b.mp4', true],
    ['videos/u1/v1/Minhas Férias (1).mp4', true],
    ['videos/u1/v1/..', false],
    ['videos/u1/v1/   ', false],
    ['videos/u1/v1/a\u0000.mp4', false],
    ['videos/u1/v1/a\n.mp4', false],
    // As pastas continuam restritas: o nome livre vale só para o arquivo.
    ['videos/u 1/v1/a.mp4', false],
    ['zips/u1/v1/a.mp4', false],
    [`videos/${'x'.repeat(1100)}/a.mp4`, false],
    // 1024 é o limite em bytes: 600 "é" são 1200 bytes, embora sejam 600 caracteres.
    [`videos/u1/v1/${'é'.repeat(600)}.mp4`, false],
  ])('chaveDeVideoValida(%j) = %j', (chave, esperado) => {
    expect(chaveDeVideoValida(chave)).toBe(esperado);
  });
});
