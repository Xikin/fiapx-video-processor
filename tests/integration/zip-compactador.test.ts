import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it, vi } from 'vitest';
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

/** Grava o zip produzido em fluxo num arquivo, como o envio ao S3 consumiria. */
async function compactarPara(pasta: string, destino: string, sinal?: AbortSignal) {
  const conteudo = await new ZipCompactador().compactar(pasta, sinal);
  await pipeline(Readable.from(conteudo), fs.createWriteStream(destino));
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
    await compactarPara(frames, destino);

    const lido = await lerZip(destino);
    expect(Object.keys(lido)).toEqual(['frame_0001.png', 'frame_0002.png']);
    expect(lido['frame_0002.png']).toBe('dois');
  });

  it('pasta sem frames gera um zip vazio válido', async () => {
    const pasta = await pastaDeTeste('zip-vazio-');
    const frames = path.join(pasta, 'frames');
    await mkdir(frames);
    const destino = path.join(pasta, 'frames.zip');

    await compactarPara(frames, destino);
    expect(await lerZip(destino)).toEqual({});
  });

  it('não grava nada em disco: o zip só existe para quem lê o fluxo', async () => {
    const pasta = await pastaDeTeste('zip-fluxo-');
    const frames = path.join(pasta, 'frames');
    await mkdir(frames);
    await writeFile(path.join(frames, 'frame_0001.png'), 'um');

    const conteudo = await new ZipCompactador().compactar(frames);
    const partes: Uint8Array[] = [];
    for await (const parte of conteudo) partes.push(parte);

    expect(Buffer.concat(partes).subarray(0, 4).toString('hex')).toBe('504b0304'); // "PK\x03\x04"
    expect(fs.readdirSync(pasta)).toEqual(['frames']); // nenhum frames.zip ao lado
  });

  it('sinal disparado interrompe a compactação com o motivo', async () => {
    const pasta = await pastaDeTeste('zip-cancelado-');
    const frames = path.join(pasta, 'frames');
    await mkdir(frames);
    await writeFile(path.join(frames, 'frame_0001.png'), 'um');
    const controle = new AbortController();

    const conteudo = await new ZipCompactador().compactar(frames, controle.signal);
    controle.abort(new Error('prazo esgotado'));

    const partes: Uint8Array[] = [];
    const leitura = (async () => {
      for await (const parte of conteudo) partes.push(parte);
    })();
    await expect(leitura).rejects.toThrow('prazo esgotado');
  });

  it('sinal já disparado nem começa', async () => {
    const pasta = await pastaDeTeste('zip-ja-cancelado-');
    const controle = new AbortController();
    controle.abort(new Error('prazo esgotado'));

    await expect(new ZipCompactador().compactar(pasta, controle.signal)).rejects.toThrow(
      'prazo esgotado',
    );
  });

  it('frame que falha na leitura rejeita a compactação em vez de derrubar o processo', async () => {
    const pasta = await pastaDeTeste('zip-erro-');
    const frames = path.join(pasta, 'frames');
    await mkdir(frames);
    for (const n of [1, 2, 3]) await writeFile(path.join(frames, `frame_000${n}.png`), `f${n}`);
    const ehOAlvo = (alvo: unknown) => String(alvo).endsWith('frame_0002.png');

    // O yazl usa o `fs` do Node por dentro (stat e depois createReadStream). Os dois
    // são interceptados para o frame 2, então o teste não depende de qual falha primeiro.
    const statOriginal = fs.stat;
    const leituraOriginal = fs.createReadStream;
    const espioes = [
      vi.spyOn(fs, 'stat').mockImplementation(((alvo: unknown, ...resto: unknown[]) => {
        const retorno = resto.at(-1) as (erro: Error | null) => void;
        if (ehOAlvo(alvo)) return retorno(new Error('ENOENT: frame sumiu'));
        return Reflect.apply(statOriginal, fs, [alvo, ...resto]);
      }) as unknown as typeof fs.stat),
      vi.spyOn(fs, 'createReadStream').mockImplementation(((alvo: unknown, ...resto: unknown[]) => {
        if (!ehOAlvo(alvo)) return Reflect.apply(leituraOriginal, fs, [alvo, ...resto]);
        return new Readable({
          read() {
            this.destroy(new Error('EIO: frame sumiu'));
          },
        });
      }) as unknown as typeof fs.createReadStream),
    ];

    try {
      await expect(compactarPara(frames, path.join(pasta, 'frames.zip'))).rejects.toThrow(
        /frame sumiu/,
      );
    } finally {
      for (const espiao of espioes) espiao.mockRestore();
    }
  });
});
