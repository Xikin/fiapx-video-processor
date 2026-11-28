import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { StartedLocalStackContainer } from '@testcontainers/localstack';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VideoInvalidoError } from '../../src/domain/erros';
import {
  METADADO_TOTAL_FRAMES,
  S3Armazenamento,
} from '../../src/infrastructure/armazenamento/s3-armazenamento';
import { iniciarS3 } from '../support/containers';
import { pastaDeTeste } from '../support/videos';

const BUCKET = 'fiapx-videos-teste';
let container: StartedLocalStackContainer;
let cliente: S3Client;
let s3: S3Armazenamento;
let pasta: string;

beforeAll(async () => {
  const iniciado = await iniciarS3(BUCKET);
  container = iniciado.container;
  cliente = iniciado.cliente;
  s3 = new S3Armazenamento({
    bucket: BUCKET,
    regiao: 'us-east-1',
    endpoint: iniciado.endpoint,
    forcePathStyle: true,
  });
  pasta = await pastaDeTeste('s3-');
  await cliente.send(
    new PutObjectCommand({ Bucket: BUCKET, Key: 'videos/u/v/a.mp4', Body: 'conteudo-do-video' }),
  );
});

afterAll(async () => {
  await container?.stop();
});

describe('S3Armazenamento (LocalStack)', () => {
  it('baixa o vídeo para o disco', async () => {
    const destino = path.join(pasta, 'video');
    await s3.baixar('videos/u/v/a.mp4', destino, 1024);
    expect(await readFile(destino, 'utf8')).toBe('conteudo-do-video');
  });

  it('vídeo inexistente é VideoInvalidoError', async () => {
    await expect(
      s3.baixar('videos/u/v/nao-existe.mp4', path.join(pasta, 'x'), 1024),
    ).rejects.toBeInstanceOf(VideoInvalidoError);
  });

  it('vídeo acima do limite é recusado sem baixar', async () => {
    const erro = await s3.baixar('videos/u/v/a.mp4', path.join(pasta, 'y'), 5).catch((e) => e);
    expect(erro).toBeInstanceOf(VideoInvalidoError);
    expect((erro as VideoInvalidoError).motivoParaUsuario).toMatch(/tamanho máximo/);
  });

  it('envia o zip com o total de frames nos metadados e o lê de volta', async () => {
    const zip = path.join(pasta, 'frames.zip');
    await writeFile(zip, 'zip-falso');

    expect(await s3.totalDeFramesDoZip('zips/v/frames.zip')).toBeNull();
    await s3.enviarZip('zips/v/frames.zip', zip, 7);
    expect(await s3.totalDeFramesDoZip('zips/v/frames.zip')).toBe(7);

    const objeto = await cliente.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: 'zips/v/frames.zip' }),
    );
    expect(objeto.ContentType).toBe('application/zip');
    expect(objeto.Metadata?.[METADADO_TOTAL_FRAMES]).toBe('7');
  });

  it('objeto sem o metadado não conta como zip pronto', async () => {
    await cliente.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: 'zips/w/frames.zip', Body: 'parcial' }),
    );
    expect(await s3.totalDeFramesDoZip('zips/w/frames.zip')).toBeNull();
  });
});
