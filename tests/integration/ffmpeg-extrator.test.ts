import { writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { VideoInvalidoError } from '../../src/domain/erros';
import { FfmpegExtrator } from '../../src/infrastructure/frames/ffmpeg-extrator';
import { FFMPEG, gerarVideo, pastaDeTeste } from '../support/videos';

const opcoes = {
  binario: FFMPEG,
  fps: 1,
  maximoDeFrames: 100,
  tempoLimiteMs: 30_000,
  maximoDePixels: 3840 * 2160,
};
/** Resolução dos vídeos de `gerarVideo` (160x120). */
const PIXELS_DA_AMOSTRA = 160 * 120;
let pasta: string;
let video: string;

beforeAll(async () => {
  pasta = await pastaDeTeste('ffmpeg-');
  video = gerarVideo(path.join(pasta, 'amostra'), 3);
});

describe('FfmpegExtrator (ffmpeg real)', () => {
  it('extrai um frame por segundo como PNG numerado', async () => {
    const saida = path.join(pasta, 'frames');
    const total = await new FfmpegExtrator(opcoes).extrair(video, saida);

    expect(total).toBe(3);
    expect((await readdir(saida)).sort()).toEqual([
      'frame_0001.png',
      'frame_0002.png',
      'frame_0003.png',
    ]);
  });

  it('respeita o teto de frames', async () => {
    const saida = path.join(pasta, 'teto');
    const extrator = new FfmpegExtrator({ ...opcoes, fps: 10, maximoDeFrames: 5 });
    expect(await extrator.extrair(video, saida)).toBe(5);
  });

  it('aceita mkv e webm, como a API', async () => {
    const mkv = gerarVideo(path.join(pasta, 'outro'), 2, 'mkv');
    expect(await new FfmpegExtrator(opcoes).extrair(mkv, path.join(pasta, 'mkv'))).toBe(2);
  });

  it('arquivo que não é vídeo vira VideoInvalidoError', async () => {
    const falso = path.join(pasta, 'falso.mp4');
    await writeFile(falso, 'isto não é um vídeo');

    const erro = await new FfmpegExtrator(opcoes)
      .extrair(falso, path.join(pasta, 'x'))
      .catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(VideoInvalidoError);
    expect((erro as VideoInvalidoError).motivoParaUsuario).toMatch(/corrompido/);
  });

  it('playlist disfarçada de vídeo não abre outros arquivos', async () => {
    const playlist = path.join(pasta, 'playlist.mp4');
    await writeFile(playlist, '#EXTM3U\n#EXTINF:1,\n/etc/passwd\n');
    await expect(
      new FfmpegExtrator(opcoes).extrair(playlist, path.join(pasta, 'hls')),
    ).rejects.toBeInstanceOf(VideoInvalidoError);
  });

  it('resolução exatamente no limite ainda é aceita', async () => {
    const extrator = new FfmpegExtrator({ ...opcoes, maximoDePixels: PIXELS_DA_AMOSTRA });
    expect(await extrator.extrair(video, path.join(pasta, 'no-limite'))).toBe(3);
  });

  it('resolução acima do limite falha o vídeo com motivo próprio, sem gerar frames', async () => {
    const saida = path.join(pasta, 'grande-demais');
    const extrator = new FfmpegExtrator({ ...opcoes, maximoDePixels: PIXELS_DA_AMOSTRA - 1 });

    const erro = await extrator.extrair(video, saida).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(VideoInvalidoError);
    expect((erro as VideoInvalidoError).motivoParaUsuario).toMatch(/resolução/);
    expect(await readdir(saida)).toEqual([]);
  });

  it('passou do tempo limite: mata o ffmpeg e falha o vídeo', async () => {
    const longo = gerarVideo(path.join(pasta, 'longo'), 60);
    const extrator = new FfmpegExtrator({ ...opcoes, fps: 10, tempoLimiteMs: 50 });
    const erro = await extrator.extrair(longo, path.join(pasta, 'lento')).catch((e) => e);
    expect(erro).toBeInstanceOf(VideoInvalidoError);
    expect((erro as VideoInvalidoError).motivoParaUsuario).toMatch(/tempo máximo/);
  });

  it('ffmpeg ausente é erro de ambiente (retentativa), não do vídeo', async () => {
    const extrator = new FfmpegExtrator({ ...opcoes, binario: '/nao/existe/ffmpeg' });
    const erro = await extrator.extrair(video, path.join(pasta, 'y')).catch((e) => e);
    expect(erro).toBeInstanceOf(Error);
    expect(erro).not.toBeInstanceOf(VideoInvalidoError);
  });
});
