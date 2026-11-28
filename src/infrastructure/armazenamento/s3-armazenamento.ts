import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  GetObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  NotFound,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { VideoInvalidoError } from '../../domain/erros';
import type { Armazenamento } from '../../domain/portas/armazenamento';

export interface OpcoesS3 {
  bucket: string;
  regiao: string;
  /** LocalStack no Compose; ausente na AWS. */
  endpoint?: string;
  forcePathStyle: boolean;
}

/** Nome do metadado (x-amz-meta-total-frames) que guarda quantos frames o zip tem. */
export const METADADO_TOTAL_FRAMES = 'total-frames';

/**
 * Leitura e escrita no bucket do FIAP X. O vídeo é baixado em streaming para o
 * disco (não cabe na memória) e o zip sobe em partes com o `Upload` do SDK, que
 * aguenta arquivos de vários GB.
 */
export class S3Armazenamento implements Armazenamento {
  private readonly cliente: S3Client;

  constructor(private readonly opcoes: OpcoesS3) {
    this.cliente = new S3Client({
      region: opcoes.regiao,
      endpoint: opcoes.endpoint,
      forcePathStyle: opcoes.forcePathStyle,
    });
  }

  async baixar(chave: string, destino: string, limiteBytes: number): Promise<void> {
    let resposta;
    try {
      resposta = await this.cliente.send(
        new GetObjectCommand({ Bucket: this.opcoes.bucket, Key: chave }),
      );
    } catch (erro) {
      if (naoEncontrado(erro))
        throw new VideoInvalidoError('O arquivo do vídeo não foi encontrado.', chave);
      throw erro;
    }

    const tamanho = resposta.ContentLength ?? 0;
    if (tamanho > limiteBytes) {
      if (resposta.Body instanceof Readable) resposta.Body.destroy(); // não baixa o resto
      throw new VideoInvalidoError(
        'O vídeo passa do tamanho máximo aceito.',
        `${tamanho} > ${limiteBytes} bytes`,
      );
    }
    if (!(resposta.Body instanceof Readable)) throw new Error('S3 não devolveu um stream');

    // O ContentLength vem do servidor; o contador confere o que de fato chega.
    let recebidos = 0;
    const limitador = new Transform({
      transform(parte: Buffer, _codificacao, pronto) {
        recebidos += parte.length;
        if (recebidos > limiteBytes)
          pronto(new VideoInvalidoError('O vídeo passa do tamanho máximo aceito.'));
        else pronto(null, parte);
      },
    });
    await pipeline(resposta.Body, limitador, createWriteStream(destino, { mode: 0o600 }));
  }

  async enviarZip(chave: string, origem: string, totalFrames: number): Promise<void> {
    const { size } = await stat(origem);
    const envio = new Upload({
      client: this.cliente,
      params: {
        Bucket: this.opcoes.bucket,
        Key: chave,
        Body: createReadStream(origem),
        ContentLength: size,
        ContentType: 'application/zip',
        Metadata: { [METADADO_TOTAL_FRAMES]: String(totalFrames) },
      },
      queueSize: 4,
      partSize: 16 * 1024 * 1024,
    });
    await envio.done();
  }

  async totalDeFramesDoZip(chave: string): Promise<number | null> {
    try {
      const cabecalho = await this.cliente.send(
        new HeadObjectCommand({ Bucket: this.opcoes.bucket, Key: chave }),
      );
      const total = Number(cabecalho.Metadata?.[METADADO_TOTAL_FRAMES]);
      // Sem o metadado o objeto não foi gravado pelo worker (ou o envio não terminou): refaz.
      return Number.isSafeInteger(total) && total > 0 ? total : null;
    } catch (erro) {
      if (naoEncontrado(erro)) return null;
      throw erro;
    }
  }
}

function naoEncontrado(erro: unknown): boolean {
  if (erro instanceof NoSuchKey || erro instanceof NotFound) return true;
  return erro instanceof S3ServiceException && erro.$metadata.httpStatusCode === 404;
}
