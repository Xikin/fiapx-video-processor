import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** ffmpeg usado nos testes: o do PATH, ou o indicado em FFMPEG_PATH. */
export const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';

export async function pastaDeTeste(prefixo = 'teste-'): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefixo));
}

/** Gera um vídeo sintético (padrão de teste do ffmpeg) de `segundos` segundos. */
export function gerarVideo(destino: string, segundos = 3, formato = 'mp4'): string {
  const arquivo = `${destino}.${formato}`;
  execFileSync(FFMPEG, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${segundos}:size=160x120:rate=10`,
    '-y',
    arquivo,
  ]);
  return arquivo;
}
