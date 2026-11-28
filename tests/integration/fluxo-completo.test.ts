import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { StartedLocalStackContainer } from '@testcontainers/localstack';
import type { StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { connect, type Channel, type ChannelModel } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { carregarEnv } from '../../src/config/env';
import { FILA_VIDEOS, montarContainer } from '../../src/container';
import {
  EXCHANGE_VIDEOS,
  TIPOS,
  videoFalhouSchema,
  videoProcessadoSchema,
} from '../../src/domain/mensageria/contratos';
import { filaDeMortas } from '../../src/infrastructure/mensageria/rabbitmq';
import { esperar, iniciarRabbitMQ, iniciarS3 } from '../support/containers';
import { LoggerEspiao } from '../support/fakes';
import { videoEnviado } from '../support/mensagens';
import { FFMPEG, gerarVideo, pastaDeTeste } from '../support/videos';

/**
 * O worker inteiro (container de produção) contra RabbitMQ, S3 (LocalStack) e
 * ffmpeg reais: a API publica `video.enviado` e espera o resultado.
 */
const BUCKET = 'fiapx-videos';
const FILA_DA_API = 'teste.api.resultados';

let rabbitMQ: StartedRabbitMQContainer;
let localstack: StartedLocalStackContainer;
let s3: S3Client;
let conexao: ChannelModel;
let canal: Channel;
let worker: ReturnType<typeof montarContainer>;
const recebidas: Record<string, unknown>[] = [];

beforeAll(async () => {
  const [mq, armazenamento] = await Promise.all([iniciarRabbitMQ(), iniciarS3(BUCKET)]);
  rabbitMQ = mq.container;
  localstack = armazenamento.container;
  s3 = armazenamento.cliente;

  const env = carregarEnv({
    RABBITMQ_URL: mq.url,
    MENSAGERIA_MAX_TENTATIVAS: '2',
    MENSAGERIA_ATRASO_RETENTATIVA_MS: '100',
    S3_BUCKET: BUCKET,
    S3_ENDPOINT: armazenamento.endpoint,
    S3_FORCE_PATH_STYLE: 'true',
    FFMPEG_PATH: FFMPEG,
    PASTA_TEMPORARIA: await pastaDeTeste('worker-'),
  });
  worker = montarContainer(env, new LoggerEspiao());
  await worker.rabbit.conectar();
  await esperar(() => worker.rabbit.conectado);

  // Faz o papel da API: escuta os resultados do worker.
  conexao = await connect(mq.url);
  canal = await conexao.createChannel();
  await canal.assertQueue(FILA_DA_API, { durable: false });
  for (const tipo of [TIPOS.PROCESSAMENTO_INICIADO, TIPOS.PROCESSADO, TIPOS.FALHOU])
    await canal.bindQueue(FILA_DA_API, EXCHANGE_VIDEOS, tipo);
  await canal.consume(FILA_DA_API, (m) => {
    if (m) recebidas.push(JSON.parse(m.content.toString()));
  });
});

afterAll(async () => {
  await worker?.rabbit.encerrar();
  await conexao?.close();
  await Promise.all([rabbitMQ?.stop(), localstack?.stop()]);
});

function publicarComoAPI(mensagem: object) {
  canal.publish(EXCHANGE_VIDEOS, TIPOS.ENVIADO, Buffer.from(JSON.stringify(mensagem)), {
    persistent: true,
    contentType: 'application/json',
  });
}

const resultadosDe = (videoId: string) => recebidas.filter((m) => m.videoId === videoId);

describe('worker de ponta a ponta', () => {
  it('vídeo válido: zip no S3 e video.processado para a API', async () => {
    const videoId = crypto.randomUUID();
    const chaveVideo = `videos/usuario-1/${videoId}/ferias.mp4`;
    const arquivo = gerarVideo(path.join(await pastaDeTeste('fluxo-'), 'ferias'), 4);
    await s3.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: chaveVideo, Body: await readFile(arquivo) }),
    );

    const base = videoEnviado();
    publicarComoAPI({
      ...base,
      id: crypto.randomUUID(),
      videoId,
      dados: { ...base.dados, chaveVideo },
    });

    const processado = await esperar(() =>
      resultadosDe(videoId).find((m) => m.tipo === TIPOS.PROCESSADO),
    );
    const resultado = videoProcessadoSchema.parse(processado);
    expect(resultado.dados).toEqual({ chaveZip: `zips/${videoId}/frames.zip`, totalFrames: 4 });
    expect(resultadosDe(videoId).map((m) => m.tipo)).toEqual([
      TIPOS.PROCESSAMENTO_INICIADO,
      TIPOS.PROCESSADO,
    ]);

    const zip = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: resultado.dados.chaveZip }),
    );
    const bytes = await zip.Body!.transformToByteArray();
    expect(Buffer.from(bytes.subarray(0, 4)).toString('hex')).toBe('504b0304'); // "PK\x03\x04"
  });

  it('arquivo que não é vídeo: video.falhou com motivo legível', async () => {
    const videoId = crypto.randomUUID();
    const chaveVideo = `videos/usuario-1/${videoId}/falso.mp4`;
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: chaveVideo, Body: 'não é vídeo' }));

    const base = videoEnviado();
    publicarComoAPI({
      ...base,
      id: crypto.randomUUID(),
      videoId,
      dados: { ...base.dados, chaveVideo },
    });

    const falhou = await esperar(() => resultadosDe(videoId).find((m) => m.tipo === TIPOS.FALHOU));
    expect(videoFalhouSchema.parse(falhou).dados.motivo).toMatch(/corrompido/);
  });

  it('mensagem fora do contrato vai para a DLQ sem resultado', async () => {
    publicarComoAPI({ tipo: 'video.enviado', lixo: true });
    await esperar(async () => (await canal.checkQueue(filaDeMortas(FILA_VIDEOS))).messageCount > 0);
  });
});
