import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import yauzl from 'yauzl';
import { ZipCompactador } from '../../src/infrastructure/compactacao/zip-compactador';
import { pastaDeTeste } from '../support/videos';

/** Lê o zip de volta: nome e conteúdo de cada entrada. */
function lerZip(arquivo: string): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.open(arquivo, { lazyEntries: true }, (erro, zip) => {
      if (erro) return reject(erro);
      const conteudo: Record<string, string> = {};
      zip.on('entry', (entrada: yauzl.Entry) => {
        zip.openReadStream(entrada, (e, stream) => {
          if (e) return reject(e);
          const partes: Buffer[] = [];
          stream.on('data', (p: Buffer) => partes.push(p));
          stream.on('end', () => {
            conteudo[entrada.fileName] = Buffer.concat(partes).toString();
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(conteudo));
      zip.readEntry();
    });
  });
}

describe('ZipCompactador', () => {
  it('junta os arquivos da pasta em ordem, ignorando subpastas', async () => {
    const pasta = await pastaDeTeste('zip-');
    const frames = path.join(pasta, 'frames');
    await mkdir(path.join(frames, 'sub'), { recursive: true });
    await writeFile(path.join(frames, 'frame_0002.png'), 'dois');
    await writeFile(path.join(frames, 'frame_0001.png'), 'um');
    await writeFile(path.join(frames, 'sub', 'ignorado.png'), 'x');

    const destino = path.join(pasta, 'frames.zip');
    await new ZipCompactador().compactar(frames, destino);

    const lido = await lerZip(destino);
    expect(Object.keys(lido)).toEqual(['frame_0001.png', 'frame_0002.png']);
    expect(lido['frame_0002.png']).toBe('dois');
  });
});
