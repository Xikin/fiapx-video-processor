import type { Channel, ChannelModel, Options } from 'amqplib';
import type { Logger } from '../../domain/portas/logger';

export const filaDeRetentativa = (fila: string) => `${fila}.retry`;
export const filaDeMortas = (fila: string) => `${fila}.dlq`;

/**
 * Entregas sem ack a mais que a fila principal tolera além das tentativas do
 * worker, antes de o próprio broker mandar a mensagem para a DLQ. É a rede de
 * segurança caso até o encerramento da mensagem esgotada (`tentativasEsgotadas`)
 * derrube o processo; no caminho normal o worker resolve antes disso.
 */
export const FOLGA_DE_ENTREGAS = 2;

export interface DeclaracaoDeFilas {
  fila: string;
  bindings: string[];
  exchange: string;
  maxTentativas: number;
}

/** Código AMQP de "a fila já existe com outros argumentos" (PRECONDITION_FAILED). */
const ARGUMENTOS_DIVERGENTES = 406;

/**
 * Fila principal, de retentativa e de mortas de um consumidor (ADR 0009).
 *
 * - **Principal: quorum, com limite de entregas.** Só a fila quorum conta as
 *   reentregas por queda do processo (`x-delivery-count`), o que permite parar
 *   um vídeo que derruba o pod sempre. Também é replicada entre os nós.
 * - **Retentativa: sem TTL na fila.** O atraso vai em cada mensagem
 *   (`expiration`, ver `RabbitMQ.reencaminhar`). Com TTL na fila, mudar
 *   `MENSAGERIA_ATRASO_RETENTATIVA_MS` faria o broker recusar a declaração e
 *   nenhum pod conseguiria subir.
 *
 * Filas criadas antes dessas regras (principal clássica, retentativa com TTL)
 * continuam funcionando: a declaração é tolerante e só avisa no log. A
 * migração está no README.
 */
export async function declararFilas(
  model: ChannelModel,
  canal: Channel,
  declaracao: DeclaracaoDeFilas,
  logger: Logger,
): Promise<void> {
  const { fila, exchange, maxTentativas } = declaracao;
  await declararTolerante(
    model,
    fila,
    {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-delivery-limit': maxTentativas + FOLGA_DE_ENTREGAS,
        // Passou do limite de entregas: o broker manda para a fila de mortas.
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': filaDeMortas(fila),
      },
    },
    logger,
  );
  await declararTolerante(
    model,
    filaDeRetentativa(fila),
    {
      durable: true,
      arguments: {
        // Expirada, a mensagem volta para a fila principal.
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': fila,
      },
    },
    logger,
  );
  await canal.assertQueue(filaDeMortas(fila), { durable: true });
  for (const binding of declaracao.bindings) await canal.bindQueue(fila, exchange, binding);
}

/**
 * Declara a fila com os argumentos atuais ou, se ela já existe com outros
 * (criada por uma versão anterior), usa a existente e avisa. Num canal próprio
 * e descartável: a recusa do broker fecha o canal em que ela acontece.
 * Devolve `true` se a fila ficou com os argumentos pedidos.
 */
async function declararTolerante(
  model: ChannelModel,
  fila: string,
  opcoes: Options.AssertQueue,
  logger: Logger,
): Promise<boolean> {
  const canal = await model.createChannel();
  // A recusa também chega como 'error' no canal; sem ouvinte, derrubaria o processo.
  canal.on('error', () => {});
  try {
    await canal.assertQueue(fila, opcoes);
    return true;
  } catch (erro) {
    if ((erro as { code?: unknown }).code !== ARGUMENTOS_DIVERGENTES) throw erro;
    logger.warn(
      {
        evento: 'fila_com_argumentos_antigos',
        fila,
        erro: erro instanceof Error ? erro.message : String(erro),
      },
      'a fila já existe com outros argumentos; usando a existente (ver migração no README)',
    );
    return false;
  } finally {
    // Depois de uma recusa o canal já está fechado, e `close` lança: nada a fazer.
    await canal.close().catch(() => {});
  }
}
