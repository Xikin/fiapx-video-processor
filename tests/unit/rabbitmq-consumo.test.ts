import { describe, expect, it, vi } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import {
  RabbitMQ,
  conferirRemetente,
  filaDeMortas,
  filaDeRetentativa,
  lerTentativa,
  usuarioDaUrl,
  type Consumidor,
} from '../../src/infrastructure/mensageria/rabbitmq';
import { MensagemInvalidaError } from '../../src/domain/mensageria/contratos';
import { LoggerEspiao } from '../support/fakes';

/**
 * Testes do caminho de consumo sem broker: o canal é um dublê e `receber`
 * (privado) é chamado direto. O comportamento com o RabbitMQ real (retentativa
 * e DLQ) fica em tests/integration/infra/rabbitmq.test.ts.
 */

const FILA = 'teste.videos';

/** Canal fechado: a amqplib lança IllegalOperationError em ack/nack. */
function canalFechado() {
  const fechado = () => {
    throw new Error('Channel closed');
  };
  return { ack: vi.fn(fechado), nack: vi.fn(fechado) };
}

function entrega(cabecalhos: Record<string, unknown> = {}, corpo: unknown = {}): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(corpo)),
    fields: { routingKey: 'video.enviado' },
    properties: { headers: cabecalhos, messageId: 'm-1' },
  } as unknown as ConsumeMessage;
}

/** Acesso ao método privado só para o teste. */
type ComReceber = {
  receber(canal: Channel, consumidor: Consumidor, entrega: ConsumeMessage): Promise<void>;
};

function montar(tratar: Consumidor['tratar']) {
  const logger = new LoggerEspiao();
  const rabbit = new RabbitMQ({
    url: 'amqp://nao-usado',
    exchange: 'x',
    servico: 'teste',
    maxTentativas: 3,
    atrasoRetentativaMs: 10,
    logger,
  });
  const consumidor: Consumidor = { fila: FILA, bindings: [], tratar };
  return { logger, rabbit: rabbit as unknown as ComReceber, consumidor };
}

describe('lerTentativa', () => {
  it.each([
    [undefined, 0],
    [null, 0],
    ['', 0],
    ['abc', 0],
    [Number.NaN, 0],
    [-5, 0],
    [1.5, 0],
    ['2', 2],
    [3, 3],
  ])('%j vira %j', (valor, esperado) => {
    expect(lerTentativa(valor)).toBe(esperado);
  });
});

describe('RabbitMQ.receber com o canal fechado', () => {
  it('mensagem tratada com sucesso: ack falho não lança nem vira falha de tratamento', async () => {
    const { logger, rabbit, consumidor } = montar(async () => {});
    const canal = canalFechado();

    await expect(
      rabbit.receber(canal as unknown as Channel, consumidor, entrega()),
    ).resolves.toBeUndefined();

    expect(canal.ack).toHaveBeenCalledTimes(1);
    expect(canal.nack).not.toHaveBeenCalled();
    expect(logger.eventos('warn')).toEqual(['canal_fechado']);
    expect(logger.eventos('error')).toEqual([]); // não aparece como "mensagem_falhou"
  });

  it('tratamento falhou e o broker caiu: nack falho não lança (antes derrubava o processo)', async () => {
    const { logger, rabbit, consumidor } = montar(async () => {
      throw new Error('banco fora do ar');
    });
    const canal = canalFechado();

    // Sem `conectar()`, o canal de publicação é null: `reencaminhar` falha como numa queda.
    await expect(
      rabbit.receber(canal as unknown as Channel, consumidor, entrega()),
    ).resolves.toBeUndefined();

    expect(canal.nack).toHaveBeenCalledWith(expect.anything(), false, true);
    expect(logger.eventos('warn')).toEqual(['canal_fechado']);
  });
});

describe('RabbitMQ.receber decide o destino pela tentativa', () => {
  /** Canal aberto e um canal de publicação falso que registra para onde a mensagem foi. */
  function comPublicacao(tratar: Consumidor['tratar']) {
    const montado = montar(tratar);
    const destinos: string[] = [];
    const publicacao = {
      sendToQueue: (fila: string, _c: Buffer, _p: unknown, cb: (erro: unknown) => void) => {
        destinos.push(fila);
        cb(null);
      },
    };
    (montado.rabbit as unknown as { canalDePublicacao: unknown }).canalDePublicacao = publicacao;
    const canal = { ack: vi.fn(), nack: vi.fn() };
    return { ...montado, destinos, canal: canal as unknown as Channel };
  }

  const falha = async () => {
    throw new Error('erro temporário');
  };

  it('cabeçalho x-tentativas inválido conta como 0 e vai para a retentativa', async () => {
    const { rabbit, consumidor, destinos, canal } = comPublicacao(falha);
    await rabbit.receber(canal, consumidor, entrega({ 'x-tentativas': 'abc' }));
    expect(destinos).toEqual([filaDeRetentativa(FILA)]);
  });

  it('na última tentativa vai para a DLQ, em vez de repetir para sempre', async () => {
    const { rabbit, consumidor, destinos, canal } = comPublicacao(falha);
    await rabbit.receber(canal, consumidor, entrega({ 'x-tentativas': 2 }));
    expect(destinos).toEqual([filaDeMortas(FILA)]);
  });
});

describe('RabbitMQ.receber informa a tentativa ao consumidor', () => {
  // As combinações de cabeçalhos estão em politica-de-retentativa.test.ts; aqui só
  // se confere que o adaptador repassa o contexto calculado ao consumidor.
  it.each([
    [{}, { tentativa: 0, ultimaTentativa: false, tentativasEsgotadas: false }],
    [{ 'x-tentativas': 2 }, { tentativa: 2, ultimaTentativa: true, tentativasEsgotadas: false }],
    [{ 'x-delivery-count': 3 }, { tentativa: 3, ultimaTentativa: true, tentativasEsgotadas: true }],
  ])('cabeçalhos %j → %j', async (cabecalhos, esperado) => {
    const tratar = vi.fn(async () => {});
    const { rabbit, consumidor } = montar(tratar);
    const canal = { ack: vi.fn(), nack: vi.fn() } as unknown as Channel;

    await rabbit.receber(canal, consumidor, entrega(cabecalhos, { ola: 1 }));

    expect(tratar).toHaveBeenCalledWith({ ola: 1 }, esperado);
  });
});

describe('RabbitMQ.receber reencaminha a falha', () => {
  function comPublicacaoDetalhada(tratar: Consumidor['tratar']) {
    const montado = montar(tratar);
    const enviadas: { fila: string; propriedades: Record<string, unknown> }[] = [];
    const publicacao = {
      sendToQueue: (
        fila: string,
        _c: unknown,
        p: Record<string, unknown>,
        cb: (e: unknown) => void,
      ) => {
        enviadas.push({ fila, propriedades: p });
        cb(null);
      },
    };
    (montado.rabbit as unknown as { canalDePublicacao: unknown }).canalDePublicacao = publicacao;
    const canal = { ack: vi.fn(), nack: vi.fn() } as unknown as Channel;
    return { ...montado, enviadas, canal };
  }

  it('retentativa: atraso na própria mensagem, contador somado e entregas zeradas', async () => {
    const { rabbit, consumidor, enviadas, canal } = comPublicacaoDetalhada(async () => {
      throw new Error('S3 fora do ar\ndetalhe interno');
    });

    await rabbit.receber(canal, consumidor, entrega({ 'x-tentativas': 0, 'x-delivery-count': 1 }));

    const [enviada] = enviadas;
    expect(enviada!.fila).toBe(filaDeRetentativa(FILA));
    expect(enviada!.propriedades.expiration).toBe('10'); // atrasoRetentativaMs do teste
    const cabecalhos = enviada!.propriedades.headers as Record<string, unknown>;
    expect(cabecalhos['x-tentativas']).toBe(2); // 0 tratadas + 1 queda + esta falha
    expect(cabecalhos).not.toHaveProperty('x-delivery-count');
    expect(cabecalhos['x-ultimo-erro']).toBe('Error: S3 fora do ar');
  });

  it('DLQ: sem expiração', async () => {
    const { rabbit, consumidor, enviadas, canal } = comPublicacaoDetalhada(async () => {
      throw new Error('sempre falha');
    });

    await rabbit.receber(canal, consumidor, entrega({ 'x-tentativas': 2 }));

    expect(enviadas[0]!.fila).toBe(filaDeMortas(FILA));
    expect(enviadas[0]!.propriedades.expiration).toBeUndefined();
  });

  it('corpo que não é JSON vai direto para a DLQ, sem chegar ao consumidor', async () => {
    const tratar = vi.fn(async () => {});
    const { rabbit, consumidor, enviadas, canal } = comPublicacaoDetalhada(tratar);
    const quebrada = { ...entrega(), content: Buffer.from('{não é json') } as ConsumeMessage;

    await rabbit.receber(canal, consumidor, quebrada);

    expect(tratar).not.toHaveBeenCalled();
    expect(enviadas.map((e) => e.fila)).toEqual([filaDeMortas(FILA)]);
  });
});

describe('usuarioDaUrl', () => {
  it.each([
    ['amqp://fiapx:senha@rabbit:5672', 'fiapx'],
    ['amqps://worker%40fiapx:s@rabbit', 'worker@fiapx'],
    ['amqp://rabbit', 'guest'],
    ['isto não é url', 'guest'],
  ])('%j → %j', (url, esperado) => {
    expect(usuarioDaUrl(url)).toBe(esperado);
  });
});

describe('conferirRemetente', () => {
  it('sem lista de aceitos não confere nada (transição)', () => {
    expect(() => conferirRemetente(undefined, undefined)).not.toThrow();
  });

  it.each([
    ['ausente', undefined, /sem user-id/],
    ['vazio', '', /sem user-id/],
    ['outro usuário', 'intruso', /"intruso"/],
    ['não texto', 42, /sem user-id/],
  ])('remetente %s é recusado', (_nome, recebido, mensagem) => {
    expect(() => conferirRemetente(['fiapx-api'], recebido)).toThrow(MensagemInvalidaError);
    expect(() => conferirRemetente(['fiapx-api'], recebido)).toThrow(mensagem);
  });

  it('corta um user-id enorme antes de pôr no erro', () => {
    const erro = (() => {
      try {
        conferirRemetente(['fiapx-api'], 'x'.repeat(10_000));
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(erro!.length).toBeLessThan(200);
  });
});

describe('RabbitMQ.receber confere o remetente', () => {
  function comRemetente(userId: unknown) {
    const tratar = vi.fn(async () => {});
    const montado = montar(tratar);
    montado.consumidor.remetente = 'fiapx-api';
    const destinos: { fila: string; userId: unknown }[] = [];
    const publicacao = {
      sendToQueue: (
        fila: string,
        _c: unknown,
        p: { userId?: unknown },
        cb: (e: unknown) => void,
      ) => {
        destinos.push({ fila, userId: p.userId });
        cb(null);
      },
    };
    (montado.rabbit as unknown as { canalDePublicacao: unknown }).canalDePublicacao = publicacao;
    const canal = { ack: vi.fn(), nack: vi.fn() } as unknown as Channel;
    const msg = entrega();
    (msg.properties as { userId?: unknown }).userId = userId;
    return { ...montado, tratar, destinos, canal, msg };
  }

  it('remetente esperado: trata normalmente', async () => {
    const { rabbit, consumidor, tratar, canal, msg, destinos } = comRemetente('fiapx-api');
    await rabbit.receber(canal, consumidor, msg);
    expect(tratar).toHaveBeenCalledTimes(1);
    expect(destinos).toEqual([]);
  });

  it('mensagem que voltou da retentativa (assinada pelo próprio worker) é aceita', async () => {
    // A URL do teste não tem usuário, então o worker se apresenta como `guest`.
    const { rabbit, consumidor, tratar, canal, msg } = comRemetente('guest');
    await rabbit.receber(canal, consumidor, msg);
    expect(tratar).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['sem user-id', undefined],
    ['de outro usuário', 'intruso'],
  ])('mensagem %s vai direto para a DLQ sem chegar ao caso de uso', async (_nome, userId) => {
    const { rabbit, consumidor, tratar, canal, msg, destinos, logger } = comRemetente(userId);
    await rabbit.receber(canal, consumidor, msg);
    expect(tratar).not.toHaveBeenCalled();
    // A cópia na DLQ sai assinada pelo worker: copiar o user-id original faria o broker recusar.
    expect(destinos).toEqual([{ fila: filaDeMortas(FILA), userId: 'guest' }]);
    expect(logger.eventos('error')).toEqual(['mensagem_falhou']);
  });
});

describe('RabbitMQ.pararDeConsumir', () => {
  type Interno = {
    assinaturas: {
      canal: { cancel: (tag: string) => Promise<unknown>; close: () => Promise<void> };
      tag: string;
    }[];
    emAndamento: Map<Promise<void>, number>;
    pararDeConsumir(limiteMs: number): Promise<boolean>;
  };

  it('cancela o consumo e espera a mensagem em andamento', async () => {
    const { rabbit } = montar(async () => {});
    const interno = rabbit as unknown as Interno;
    const cancel = vi.fn(async () => ({}));
    const close = vi.fn(async () => {});
    interno.assinaturas.push({ canal: { cancel, close }, tag: 'ctag-1' });
    let terminar!: () => void;
    interno.emAndamento.set(new Promise<void>((r) => (terminar = r)), Date.now());

    const parada = interno.pararDeConsumir(5_000);
    expect(cancel).toHaveBeenCalledWith('ctag-1');
    terminar();
    await expect(parada).resolves.toBe(true);
    expect(close).toHaveBeenCalled(); // garante que o broker processou os acks
  });

  it('espera também o tratamento que começa durante a espera (entrega atrasada)', async () => {
    const { rabbit } = montar(async () => {});
    const interno = rabbit as unknown as Interno;
    let terminarPrimeiro!: () => void;
    let terminarAtrasado!: () => void;
    const atrasado = new Promise<void>((r) => (terminarAtrasado = r));
    interno.emAndamento.set(
      new Promise<void>((r) => (terminarPrimeiro = r)).then(() => {
        // Chegou uma entrega entre o `consume` de uma reconexão e o `cancel` dela.
        interno.emAndamento.set(atrasado, Date.now());
      }),
      Date.now(),
    );

    let terminou = false;
    const parada = interno.pararDeConsumir(5_000).then((r) => (terminou = r));
    terminarPrimeiro();
    await new Promise((r) => setTimeout(r, 10));
    expect(terminou).toBe(false); // ainda esperando o atrasado

    terminarAtrasado();
    await parada;
    expect(terminou).toBe(true);
  });

  it('desiste depois do limite e avisa que ficou pendência', async () => {
    const { rabbit } = montar(async () => {});
    const interno = rabbit as unknown as Interno;
    interno.emAndamento.set(new Promise<void>(() => {}), Date.now());

    await expect(interno.pararDeConsumir(20)).resolves.toBe(false);
  });
});

describe('RabbitMQ.tratamentoMaisAntigoMs (sonda de vida)', () => {
  it('mede o tratamento mais antigo em andamento, ou 0 sem nenhum', () => {
    const { rabbit } = montar(async () => {});
    const sonda = rabbit as unknown as {
      tratamentoMaisAntigoMs(agora: number): number;
      emAndamento: Map<Promise<void>, number>;
    };
    expect(sonda.tratamentoMaisAntigoMs(10_000)).toBe(0);

    sonda.emAndamento.set(Promise.resolve(), 7_000);
    sonda.emAndamento.set(Promise.resolve(), 4_000);
    expect(sonda.tratamentoMaisAntigoMs(10_000)).toBe(6_000);
  });
});
