import { ProcessarVideoUseCase } from './application/processar-video.use-case';
import type { Env } from './config/env';
import { EXCHANGE_VIDEOS, ORIGEM_WORKER, TIPOS } from './domain/mensageria/contratos';
import type { Logger } from './domain/portas/logger';
import { relogioDoSistema } from './domain/portas/relogio';
import { S3Armazenamento } from './infrastructure/armazenamento/s3-armazenamento';
import { ZipCompactador } from './infrastructure/compactacao/zip-compactador';
import { FfmpegExtrator } from './infrastructure/frames/ffmpeg-extrator';
import { RabbitMQ } from './infrastructure/mensageria/rabbitmq';
import { AreaTemporariaLocal } from './infrastructure/temporario/area-temporaria-local';

/** Fila consumida pelo worker; o ScaledObject do KEDA observa esta fila (ADR 0004). */
export const FILA_VIDEOS = 'video-processor.videos';

/** Composition root: liga as portas aos adaptadores reais. */
export function montarContainer(env: Env, logger: Logger) {
  const rabbit = new RabbitMQ({
    url: env.RABBITMQ_URL,
    exchange: EXCHANGE_VIDEOS,
    servico: ORIGEM_WORKER,
    maxTentativas: env.MENSAGERIA_MAX_TENTATIVAS,
    atrasoRetentativaMs: env.MENSAGERIA_ATRASO_RETENTATIVA_MS,
    logger,
  });

  const processarVideo = new ProcessarVideoUseCase(
    {
      armazenamento: new S3Armazenamento({
        bucket: env.S3_BUCKET,
        regiao: env.AWS_REGION,
        endpoint: env.S3_ENDPOINT,
        forcePathStyle: env.S3_FORCE_PATH_STYLE,
        contaDona: env.S3_CONTA_DONA,
      }),
      extrator: new FfmpegExtrator({
        binario: env.FFMPEG_PATH,
        fps: env.FRAMES_POR_SEGUNDO,
        maximoDeFrames: env.FRAMES_MAXIMO,
        tempoLimiteMs: env.PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS * 1000,
        maximoDePixels: env.VIDEO_PIXELS_MAXIMO,
        threads: env.FFMPEG_THREADS,
      }),
      compactador: new ZipCompactador(),
      areaTemporaria: new AreaTemporariaLocal(env.PASTA_TEMPORARIA),
      publicador: rabbit,
      relogio: relogioDoSistema,
      logger,
    },
    {
      tamanhoMaximoBytes: env.VIDEO_TAMANHO_MAXIMO_MB * 1024 * 1024,
      prazoTotalMs: env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS * 1000,
    },
  );

  rabbit.registrar({
    fila: FILA_VIDEOS,
    bindings: [TIPOS.ENVIADO],
    prefetch: env.WORKER_CONCORRENCIA,
    // Só a API pode pedir processamento de vídeo (ver `Consumidor.remetente`).
    remetente: env.MENSAGERIA_REMETENTE_API,
    tratar: (mensagem, contexto) => processarVideo.execute(mensagem, contexto),
  });

  return { rabbit, processarVideo };
}
