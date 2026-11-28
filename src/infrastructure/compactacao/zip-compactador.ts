import { createReadStream, createWriteStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import type { Compactador } from '../../domain/portas/processamento';

/**
 * Gera o zip em streaming, sem carregar os frames na memória. PNG já é
 * comprimido, então os arquivos entram sem compressão (`compress: false`):
 * o zip fica do mesmo tamanho e sai bem mais rápido.
 */
export class ZipCompactador implements Compactador {
  async compactar(pasta: string, destino: string): Promise<void> {
    const entradas = await readdir(pasta, { withFileTypes: true });
    const arquivos = entradas
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();

    const zip = new ZipFile();
    for (const nome of arquivos)
      zip.addReadStream(createReadStream(path.join(pasta, nome)), nome, { compress: false });
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(destino, { mode: 0o600 }));
  }
}
