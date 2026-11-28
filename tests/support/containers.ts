import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { LocalstackContainer, type StartedLocalStackContainer } from '@testcontainers/localstack';
import { RabbitMQContainer, type StartedRabbitMQContainer } from '@testcontainers/rabbitmq';

/** Mesmas versões do docker-compose.yml da video-api, para testar o que roda de verdade. */
export const IMAGENS = {
  rabbitmq: 'rabbitmq:4.1-management-alpine',
  localstack: 'localstack/localstack:4.0',
};

export async function iniciarRabbitMQ(): Promise<{
  container: StartedRabbitMQContainer;
  url: string;
}> {
  const container = await new RabbitMQContainer(IMAGENS.rabbitmq).start();
  return { container, url: container.getAmqpUrl() };
}

export async function iniciarS3(bucket: string): Promise<{
  container: StartedLocalStackContainer;
  endpoint: string;
  cliente: S3Client;
}> {
  const container = await new LocalstackContainer(IMAGENS.localstack)
    .withEnvironment({ SERVICES: 's3' })
    .start();
  const endpoint = container.getConnectionUri();
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  const cliente = new S3Client({ region: 'us-east-1', endpoint, forcePathStyle: true });
  await cliente.send(new CreateBucketCommand({ Bucket: bucket }));
  return { container, endpoint, cliente };
}

export async function esperar<T>(
  condicao: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  { tempoMs = 30_000, intervaloMs = 100 } = {},
): Promise<T> {
  const limite = Date.now() + tempoMs;
  while (Date.now() < limite) {
    const valor = await condicao();
    if (valor) return valor;
    await new Promise((r) => setTimeout(r, intervaloMs));
  }
  throw new Error(`condição não satisfeita em ${tempoMs} ms`);
}
