import { createWriteStream } from 'node:fs';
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
import type { ConteudoEmFluxo } from '../../domain/portas/processamento';

export interface OpcoesS3 {
  bucket: string;
  regiao: string;
  /** LocalStack no Compose; ausente na AWS. */
  endpoint?: string;
  forcePathStyle: boolean;
  /**
   * Conta AWS dona do bucket (`ExpectedBucketOwner`). Definida, o S3 responde
   * 403 se o bucket for de outra conta, em vez de o worker ler ou gravar nele.
   * Ausente, o parâmetro não é enviado (LocalStack e ambientes antigos).
   */
  contaDona?: string;
}

/** Nome do metadado (x-amz-meta-total-frames) que guarda quantos frames o zip tem. */
export const METADADO_TOTAL_FRAMES = 'total-frames';

/**
 * Limites do cliente HTTP. Sem eles o SDK espera para sempre por um socket
 * parado, e o vídeo fica preso sem erro nenhum. `requestTimeout` mede
 * inatividade do socket, não a duração total: um download de 500 MB que segue
 * chegando não é interrompido. A duração total é limitada pelo prazo do caso de uso.
 */
export const TEMPOS_LIMITE_S3 = { connectionTimeout: 5_000, requestTimeout: 60_000 } as const;

/**
 * Leitura e escrita no bucket do FIAP X. O vídeo é baixado em streaming para o
 * disco (não cabe na memória) e o zip sobe em partes com o `Upload` do SDK, que
 * aguenta arquivos de vários GB.
 *
 * O vídeo vai para o disco, e não direto para o ffmpeg, de propósito: num MP4 o
 * índice (`moov`) costuma ficar no fim do arquivo, e o ffmpeg precisa voltar no
 * arquivo para ler os frames.
 */
export class S3Armazenamento implements Armazenamento {
  private readonly cliente: S3Client;

  constructor(private readonly opcoes: OpcoesS3) {
    this.cliente = new S3Client({
      region: opcoes.regiao,
      endpoint: opcoes.endpoint,
      forcePathStyle: opcoes.forcePathStyle,
      requestHandler: { ...TEMPOS_LIMITE_S3 },
    });
  }

  async baixar(
    chave: string,
    destino: string,
    limiteBytes: number,
    sinal?: AbortSignal,
  ): Promise<void> {
    let resposta;
    try {
      resposta = await this.cliente.send(
        new GetObjectCommand({
          Bucket: this.opcoes.bucket,
          Key: chave,
          ExpectedBucketOwner: this.opcoes.contaDona,
        }),
        { abortSignal: sinal },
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
    // Com o sinal, o `pipeline` destrói os três streams: o socket e o arquivo são fechados.
    await pipeline(resposta.Body, limitador, createWriteStream(destino, { mode: 0o600 }), {
      signal: sinal,
    });
  }

  async enviarZip(
    chave: string,
    conteudo: ConteudoEmFluxo,
    totalFrames: number,
    sinal?: AbortSignal,
  ): Promise<void> {
    sinal?.throwIfAborted();
    // Tamanho desconhecido de antemão (o zip ainda está sendo gerado): o `Upload`
    // junta partes de `partSize` na memória, no máximo `partSize × queueSize` (64 MB).
    const corpo = conteudo instanceof Readable ? conteudo : Readable.from(conteudo);
    const envio = new Upload({
      client: this.cliente,
      params: {
        Bucket: this.opcoes.bucket,
        Key: chave,
        ExpectedBucketOwner: this.opcoes.contaDona,
        Body: corpo,
        ContentType: 'application/zip',
        Metadata: { [METADADO_TOTAL_FRAMES]: String(totalFrames) },
      },
      queueSize: 4,
      partSize: 16 * 1024 * 1024,
      // Falhou no meio: o multipart é abortado e as partes enviadas, descartadas.
      // Como o objeto só existe quando o envio completa, nunca fica um zip pela metade.
      leavePartsOnError: false,
    });

    const abortar = () => void envio.abort().catch(() => {});
    sinal?.addEventListener('abort', abortar, { once: true });
    try {
      await envio.done();
    } finally {
      sinal?.removeEventListener('abort', abortar);
      // Se o envio falhou antes de ler tudo, encerra o zip: senão o compactador fica
      // com um frame aberto esperando alguém ler. Depois de um envio completo, não faz nada.
      corpo.destroy();
    }
  }

  async totalDeFramesDoZip(chave: string): Promise<number | null> {
    try {
      const cabecalho = await this.cliente.send(
        new HeadObjectCommand({
          Bucket: this.opcoes.bucket,
          Key: chave,
          ExpectedBucketOwner: this.opcoes.contaDona,
        }),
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
