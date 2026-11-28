import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Channel, type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import {
  RabbitMQ,
  filaDeMortas,
  filaDeRetentativa,
  usuarioDaUrl,
} from '../../src/infrastructure/mensageria/rabbitmq';
import { FOLGA_DE_ENTREGAS } from '../../src/infrastructure/mensageria/topologia';
import { MensagemInvalidaError } from '../../src/domain/mensageria/contratos';
import { LoggerEspiao } from '../support/fakes';
import { esperar, iniciarRabbitMQ } from '../support/containers';

const EXCHANGE = 'fiapx.videos.teste';
let container: StartedRabbitMQContainer;
let url: string;
let inspecao: ChannelModel;

beforeAll(async () => {
  ({ container, url } = await iniciarRabbitMQ());
  inspecao = await connect(url);
});

afterAll(async () => {
  await inspecao?.close();
  await container?.stop();
});

async function contar(fila: string): Promise<number> {
  const canal = await inspecao.createChannel();
  try {
    return (await canal.checkQueue(fila)).messageCount;
  } finally {
    await canal.close();
  }
}

function rabbit(logger = new LoggerEspiao()) {
  return new RabbitMQ({
    url,
    exchange: EXCHANGE,
    servico: 'teste',
    maxTentativas: 3,
    atrasoRetentativaMs: 50,
    logger,
  });
}

const mensagem = (tipo: string) => ({
  id: crypto.randomUUID(),
  tipo,
  videoId: crypto.randomUUID(),
});

describe('RabbitMQ (broker real)', () => {
  it('entrega ao consumidor certo pelo routing key e faz ack', async () => {
    const recebidas: unknown[] = [];
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.entrega',
      bindings: ['video.enviado'],
      tratar: async (m) => void recebidas.push(m),
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    const m = mensagem('video.enviado');
    await mq.publicar('video.enviado', m);

    await esperar(async () => recebidas.length === 1);
    expect(recebidas[0]).toEqual(m);
    expect(await contar('teste.entrega')).toBe(0);
    await mq.encerrar();
  });

  it('erro passageiro volta pela fila de retentativa e depois é tratado', async () => {
    let chamadas = 0;
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.retentativa',
      bindings: ['video.processado'],
      tratar: async () => {
        chamadas++;
        if (chamadas < 2) throw new Error('banco ocupado');
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    await mq.publicar('video.processado', mensagem('video.processado'));
    await esperar(async () => chamadas === 2);
    expect(await contar(filaDeMortas('teste.retentativa'))).toBe(0);
    await mq.encerrar();
  });

  it('esgotadas as tentativas, a mensagem vai para a DLQ', async () => {
    const logger = new LoggerEspiao();
    let chamadas = 0;
    const contextos: unknown[] = [];
    const mq = rabbit(logger);
    mq.registrar({
      fila: 'teste.esgota',
      bindings: ['video.falhou'],
      tratar: async (_m, contexto) => {
        contextos.push(contexto);
        chamadas++;
        throw new Error('sempre falha');
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    await mq.publicar('video.falhou', mensagem('video.falhou'));
    await esperar(async () => (await contar(filaDeMortas('teste.esgota'))) === 1);
    expect(chamadas).toBe(3);
    expect(contextos).toEqual([
      { tentativa: 0, ultimaTentativa: false, tentativasEsgotadas: false },
      { tentativa: 1, ultimaTentativa: false, tentativasEsgotadas: false },
      { tentativa: 2, ultimaTentativa: true, tentativasEsgotadas: false },
    ]);
    expect(await contar(filaDeRetentativa('teste.esgota'))).toBe(0);
    expect(logger.eventos('warn').filter((e) => e === 'mensagem_falhou')).toHaveLength(2);
    expect(logger.eventos('error')).toContain('mensagem_falhou');
    await mq.encerrar();
  });

  it('quedas do processo contam como tentativas (fila quorum, x-delivery-count)', async () => {
    const fila = 'teste.quedas';
    // Mesma declaração que o worker faz, para a fila existir antes de ele consumir.
    const preparo = await inspecao.createChannel();
    await preparo.assertQueue(fila, {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-delivery-limit': 3 + FOLGA_DE_ENTREGAS,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': filaDeMortas(fila),
      },
    });
    preparo.sendToQueue(fila, Buffer.from('{}'));
    await preparo.close();

    // Três "pods" pegam a mensagem e morrem antes do ack.
    for (let queda = 0; queda < 3; queda++) {
      const canal = await inspecao.createChannel();
      await new Promise<void>((recebeu) => {
        void canal.consume(fila, (entrega) => entrega && recebeu());
      });
      await canal.close(); // como um pod que morre: a mensagem volta sem ack
    }

    const contextos: unknown[] = [];
    const mq = rabbit();
    mq.registrar({ fila, bindings: [], tratar: async (_m, c) => void contextos.push(c) });
    await mq.conectar();
    await esperar(async () => contextos.length === 1);
    expect(contextos[0]).toEqual({
      tentativa: 3,
      ultimaTentativa: true,
      tentativasEsgotadas: true,
    });
    await mq.encerrar();
  });

  it('filas criadas por uma versão anterior continuam funcionando (migração tolerante)', async () => {
    const fila = 'teste.legada';
    const logger = new LoggerEspiao();
    // Fila principal clássica e retentativa com TTL de 10 min, como a versão anterior criava.
    const preparo = await inspecao.createChannel();
    await preparo.assertQueue(fila, { durable: true });
    await preparo.assertQueue(filaDeRetentativa(fila), {
      durable: true,
      arguments: {
        'x-message-ttl': 600_000,
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': fila,
      },
    });
    await preparo.close();

    let chamadas = 0;
    const mq = rabbit(logger);
    mq.registrar({
      fila,
      bindings: ['video.legada'],
      tratar: async () => {
        if (++chamadas === 1) throw new Error('erro passageiro');
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);
    expect(logger.eventos('warn')).toContain('fila_com_argumentos_antigos');

    // O atraso por mensagem (50 ms) vale mesmo com o TTL antigo da fila (10 min).
    await mq.publicar('video.legada', mensagem('video.legada'));
    await esperar(async () => chamadas === 2, { tempoMs: 10_000 });
    await mq.encerrar();
  });

  it('canal de publicação fechado pelo broker é reaberto', async () => {
    const recebidas: unknown[] = [];
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.reabre-publicacao',
      bindings: ['video.reabre-publicacao'],
      tratar: async (m) => void recebidas.push(m),
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    const interno = mq as unknown as { canalDePublicacao: ConfirmChannel | null };
    const antigo = interno.canalDePublicacao!;
    // Exchange inexistente: o broker responde 404 fechando só este canal.
    antigo.publish('exchange-que-nao-existe', 'x', Buffer.from('{}'));
    await esperar(async () => interno.canalDePublicacao && interno.canalDePublicacao !== antigo);

    await mq.publicar('video.reabre-publicacao', mensagem('video.reabre-publicacao'));
    await esperar(async () => recebidas.length === 1);
    await mq.encerrar();
  });

  it('canal de consumo fechado com a conexão de pé é reaberto', async () => {
    const recebidas: unknown[] = [];
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.reabre-consumo',
      bindings: ['video.reabre-consumo'],
      tratar: async (m) => void recebidas.push(m),
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    // Como o `consumer_timeout` faria: o canal de consumo fecha, a conexão não.
    const interno = mq as unknown as { assinaturas: { canal: Channel }[] };
    const antigo = interno.assinaturas[0]!.canal;
    await antigo.close();
    await esperar(async () => interno.assinaturas.some((a) => a.canal !== antigo));

    await mq.publicar('video.reabre-consumo', mensagem('video.reabre-consumo'));
    await esperar(async () => recebidas.length === 1);
    await mq.encerrar();
  });

  it('mensagem inválida ou JSON quebrado vai direto para a DLQ, sem retentativa', async () => {
    let chamadas = 0;
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.invalida',
      bindings: ['video.invalido'],
      tratar: async () => {
        chamadas++;
        throw new MensagemInvalidaError('fora do contrato');
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    await mq.publicar('video.invalido', mensagem('video.invalido'));
    const canal = await inspecao.createChannel();
    canal.sendToQueue('teste.invalida', Buffer.from('{não é json'));
    await canal.close();

    await esperar(async () => (await contar(filaDeMortas('teste.invalida'))) === 2);
    expect(chamadas).toBe(1);
    await mq.encerrar();
  });

  it('o broker recusa user-id diferente do usuário da conexão (é isso que torna a checagem confiável)', async () => {
    const canal = await inspecao.createConfirmChannel();
    // Sem ouvinte de 'error', o fechamento do canal pelo broker derrubaria o teste.
    const erro = new Promise<Error>((resolve) => canal.on('error', resolve));
    canal.sendToQueue('qualquer', Buffer.from('{}'), { userId: 'fiapx-api-forjado' });
    expect((await erro).message).toMatch(/PRECONDITION_FAILED|user_id/i);
  });

  it('com remetente configurado: recusa quem não assina e aceita a volta da retentativa', async () => {
    let chamadas = 0;
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.remetente',
      bindings: ['video.remetente'],
      remetente: 'fiapx-api',
      tratar: async () => {
        chamadas++;
        if (chamadas === 1) throw new Error('erro passageiro');
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    const canal = await inspecao.createChannel();
    // Sem user-id: qualquer um com acesso ao broker publicaria assim.
    canal.sendToQueue('teste.remetente', Buffer.from('{}'));
    await esperar(async () => (await contar(filaDeMortas('teste.remetente'))) === 1);
    expect(chamadas).toBe(0);

    // Assinada pelo usuário da conexão (no teste, o mesmo do worker): falha uma vez,
    // vai para a retentativa reassinada pelo worker e, na volta, é aceita e tratada.
    canal.sendToQueue('teste.remetente', Buffer.from('{}'), { userId: usuarioDaUrl(url) });
    await canal.close();
    await esperar(async () => chamadas === 2);
    expect(await contar(filaDeMortas('teste.remetente'))).toBe(1);
    await mq.encerrar();
  });

  it('publicar sem nenhuma fila ligada ao routing key falha, para o worker tentar de novo', async () => {
    const mq = rabbit();
    await mq.conectar();
    await esperar(async () => mq.conectado);
    await expect(mq.publicar('ninguem.escuta', mensagem('x'))).rejects.toThrow(/Nenhuma fila/);
    await mq.encerrar();
  });

  it('publicar desconectado falha na hora', async () => {
    const mq = rabbit();
    expect(mq.conectado).toBe(false);
    await expect(mq.publicar('x', mensagem('x'))).rejects.toThrow('RabbitMQ indisponível');
    await mq.encerrar();
  });

  it('pararDeConsumir: a mensagem em andamento termina e nada novo é recebido', async () => {
    let liberar!: () => void;
    const tratadas: string[] = [];
    const mq = rabbit();
    mq.registrar({
      fila: 'teste.parada',
      bindings: ['video.parada'],
      prefetch: 1,
      tratar: async (m) => {
        await new Promise<void>((r) => (liberar = r));
        tratadas.push((m as { id: string }).id);
      },
    });
    await mq.conectar();
    await esperar(async () => mq.conectado);

    const primeira = mensagem('video.parada');
    await mq.publicar('video.parada', primeira);
    await esperar(async () => liberar !== undefined);

    const parada = mq.pararDeConsumir(5_000);
    await mq.publicar('video.parada', mensagem('video.parada'));
    liberar();
    await expect(parada).resolves.toBe(true);

    expect(tratadas).toEqual([primeira.id]);
    await mq.encerrar();
    expect(await contar('teste.parada')).toBe(1); // a segunda fica para outro pod
  });
});
