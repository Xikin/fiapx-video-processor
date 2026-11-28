import {
  connect,
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from 'amqplib';
import type { ContextoDeEntrega } from '../../domain/portas/consumo';
import type { Logger } from '../../domain/portas/logger';
import type { PublicadorDeMensagens } from '../../domain/portas/publicador';
import { MensagemInvalidaError } from '../../domain/mensageria/contratos';
import {
  CABECALHO_ENTREGAS,
  CABECALHO_TENTATIVAS,
  contextoDaEntrega,
  destinoDaFalha,
  resumoDoErro,
} from './politica-de-retentativa';
import { declararFilas, filaDeMortas, filaDeRetentativa } from './topologia';

// Reexportados para quem já importava daqui; as definições moram nos módulos de origem.
export type { ContextoDeEntrega } from '../../domain/portas/consumo';
export { lerTentativa } from './politica-de-retentativa';
export { filaDeMortas, filaDeRetentativa } from './topologia';

export interface Consumidor {
  fila: string;
  bindings: string[];
  prefetch?: number;
  /**
   * Usuário do RabbitMQ que pode publicar nesta fila (propriedade `user-id`).
   * O broker recusa uma publicação cujo `user-id` não seja o usuário da própria
   * conexão (*validated user-id*), então este é o único dado da mensagem que o
   * remetente não consegue forjar; o campo `origem` do corpo ele escreve como quiser.
   * Ausente: aceita qualquer remetente (comportamento antigo, para a transição).
   */
  remetente?: string;
  tratar(mensagem: unknown, contexto: ContextoDeEntrega): Promise<void>;
}

/** Quanto do `user-id` recebido entra no log e no cabeçalho de erro (vem de fora). */
const LIMITE_REMETENTE_NO_LOG = 100;

/** Espera antes de reabrir um canal que o broker fechou (e entre novas tentativas). */
const ATRASO_PARA_REABRIR_CANAL_MS = 1_000;

/**
 * Recusa a mensagem que não veio de um remetente aceito. Lança
 * `MensagemInvalidaError`, então ela vai direto para a DLQ, sem retentativa:
 * repetir não muda quem publicou. `aceitos` ausente desliga a checagem.
 */
export function conferirRemetente(aceitos: readonly string[] | undefined, recebido: unknown): void {
  if (aceitos === undefined || (typeof recebido === 'string' && aceitos.includes(recebido))) return;
  const descricao =
    typeof recebido === 'string' && recebido !== ''
      ? `"${recebido.slice(0, LIMITE_REMETENTE_NO_LOG)}"`
      : '(sem user-id)';
  throw new MensagemInvalidaError(`remetente não autorizado: ${descricao}`);
}

export interface OpcoesRabbitMQ {
  url: string;
  exchange: string;
  servico: string;
  maxTentativas: number;
  atrasoRetentativaMs: number;
  logger: Logger;
}

/**
 * Usuário com que a amqplib autentica: o da URL ou, sem usuário nela, `guest`
 * (o padrão da biblioteca). URL inválida também vira `guest`: quem recusa a
 * URL de verdade é o `connect`, com uma mensagem melhor.
 */
export function usuarioDaUrl(url: string): string {
  try {
    return decodeURIComponent(new URL(url).username) || 'guest';
  } catch {
    return 'guest';
  }
}

/**
 * Corpo da mensagem em JSON. Um corpo ilegível vira `MensagemInvalidaError`
 * aqui, onde a causa é conhecida: classificar por `SyntaxError` lá na frente
 * também mandaria para a DLQ, sem retentativa, um `SyntaxError` qualquer
 * lançado por um bug dentro do tratamento.
 */
function lerCorpo(entrega: ConsumeMessage): unknown {
  try {
    return JSON.parse(entrega.content.toString('utf8'));
  } catch {
    throw new MensagemInvalidaError('mensagem fora do contrato: o corpo não é JSON válido');
  }
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro);
}

function conectarComRecuperacao(url: string, setup: (model: ChannelModel) => Promise<void>) {
  return connect(url, {
    recovery: { initialDelay: 500, maxDelay: 15_000, initialMaxRetries: 20, setup },
  });
}

type Conexao = Awaited<ReturnType<typeof conectarComRecuperacao>>;

/**
 * Adaptador do RabbitMQ (ADR 0003):
 * - publicação com confirmação do broker e `mandatory`, para não perder mensagem sem fila;
 * - cada consumidor tem fila principal (quorum), fila de retentativa e fila de mortas
 *   (ver `topologia.ts`); a regra de para onde vai cada falha está em `politica-de-retentativa.ts`;
 * - ack só depois de tratar: se o processo cair, a mensagem volta para a fila;
 * - canais que o broker fecha com a conexão de pé são reabertos aqui; a queda da
 *   conexão inteira fica com a recuperação da amqplib, que chama `configurar` de novo.
 */
export class RabbitMQ implements PublicadorDeMensagens {
  private conexao: Conexao | null = null;
  /** Conexão AMQP atual; muda a cada reconexão. Canais de uma conexão antiga não são reabertos. */
  private model: ChannelModel | null = null;
  private canalDePublicacao: ConfirmChannel | null = null;
  private readonly consumidores: Consumidor[] = [];
  private readonly devolvidas = new Set<string>();
  /** Canais e tags de consumo ativos, para parar de receber no encerramento. */
  private readonly assinaturas: { canal: Channel; tag: string }[] = [];
  /**
   * Mensagens em tratamento agora e quando cada uma começou (ms). O encerramento
   * espera por elas; a sonda de vida olha a mais antiga.
   */
  private readonly emAndamento = new Map<Promise<void>, number>();
  private consumindo = true;
  /** `encerrar` foi chamado: nenhum canal deve ser reaberto. */
  private encerrado = false;
  /** Usuário desta conexão: o broker só aceita publicação com este `user-id`. */
  private readonly usuarioProprio: string;

  constructor(private readonly opcoes: OpcoesRabbitMQ) {
    this.usuarioProprio = usuarioDaUrl(opcoes.url);
  }

  registrar(consumidor: Consumidor): void {
    this.consumidores.push(consumidor);
  }

  get conectado(): boolean {
    return this.canalDePublicacao !== null;
  }

  /** Há quanto tempo começou o tratamento mais antigo ainda em andamento (0 se nenhum). */
  tratamentoMaisAntigoMs(agora: number = Date.now()): number {
    let maisAntigo = agora;
    for (const inicio of this.emAndamento.values()) maisAntigo = Math.min(maisAntigo, inicio);
    return agora - maisAntigo;
  }

  async conectar(): Promise<void> {
    const { logger } = this.opcoes;
    this.conexao = await conectarComRecuperacao(this.opcoes.url, (model) => this.configurar(model));
    this.conexao.on('disconnect', (erro: Error) => {
      this.canalDePublicacao = null;
      this.model = null; // a conexão caiu: os canais dela não são mais reabertos
      logger.warn(
        { evento: 'mensageria_desconectada', erro: erro?.message },
        'RabbitMQ desconectado',
      );
    });
    this.conexao.on('reconnect-failed', (erro: Error) =>
      logger.error(
        { evento: 'mensageria_reconexao_falhou', erro: erro?.message },
        'RabbitMQ: tentativas de reconexão esgotadas',
      ),
    );
  }

  /**
   * Encerramento gracioso (SIGTERM do Kubernetes): para de receber mensagens
   * novas e espera as que estão em tratamento terminarem, até `limiteMs`. O que
   * não terminar a tempo fica sem ack e o broker entrega a outro pod.
   */
  async pararDeConsumir(limiteMs: number): Promise<boolean> {
    this.consumindo = false;
    await Promise.all(this.assinaturas.map(({ canal, tag }) => canal.cancel(tag).catch(() => {})));

    const terminou = await this.esperarTratamentos(limiteMs);
    if (!terminou) return false;
    // Fechar o canal espera a resposta do broker, que só vem depois de ele processar
    // os acks enviados antes; sem isso, fechar a conexão logo em seguida podia
    // perder o último ack e o vídeo já pronto seria entregue de novo.
    const assinaturas = this.assinaturas.splice(0);
    await Promise.all(assinaturas.map(({ canal }) => canal.close().catch(() => {})));
    return true;
  }

  async encerrar(): Promise<void> {
    this.encerrado = true;
    const conexao = this.conexao;
    this.conexao = null;
    this.model = null;
    this.canalDePublicacao = null;
    if (conexao) await conexao.close();
  }

  async publicar(
    routingKey: string,
    mensagem: { id: string; tipo: string; videoId: string },
  ): Promise<void> {
    const canal = this.canalDePublicacao;
    if (!canal) throw new Error('RabbitMQ indisponível');

    await new Promise<void>((resolve, reject) => {
      canal.publish(
        this.opcoes.exchange,
        routingKey,
        Buffer.from(JSON.stringify(mensagem)),
        {
          persistent: true,
          mandatory: true,
          contentType: 'application/json',
          messageId: mensagem.id,
          type: mensagem.tipo,
          correlationId: mensagem.videoId,
          appId: this.opcoes.servico,
          // Validado pelo broker: a API pode conferir que o resultado veio do worker.
          userId: this.usuarioProprio,
          timestamp: Math.floor(Date.now() / 1000),
        },
        (erro) =>
          erro ? reject(erro instanceof Error ? erro : new Error(String(erro))) : resolve(),
      );
    });

    if (this.devolvidas.delete(mensagem.id))
      throw new Error(`Nenhuma fila recebe "${routingKey}"; a mensagem será reenviada`);
  }

  /**
   * Espera os tratamentos em andamento, até `limiteMs`, inclusive os que
   * começarem durante a espera: uma entrega pode chegar entre o `consume` de uma
   * reconexão e o `cancel` atrasado dela (ver `iniciarConsumo`).
   */
  private async esperarTratamentos(limiteMs: number): Promise<boolean> {
    const limite = Date.now() + limiteMs;
    const vistos = new Set<Promise<void>>();
    for (;;) {
      const novos = [...this.emAndamento.keys()].filter((tratamento) => !vistos.has(tratamento));
      if (novos.length === 0) return true;
      for (const tratamento of novos) vistos.add(tratamento);

      const restante = limite - Date.now();
      if (restante <= 0) return false;
      let relogio: NodeJS.Timeout | undefined;
      const prazo = new Promise<false>((resolve) => {
        relogio = setTimeout(() => resolve(false), restante);
      });
      const lote = Promise.allSettled(novos).then(() => true as const);
      const terminou = await Promise.race([lote, prazo]);
      clearTimeout(relogio);
      if (!terminou) return false;
    }
  }

  private async configurar(model: ChannelModel): Promise<void> {
    this.model = model;
    this.assinaturas.length = 0; // numa reconexão, as assinaturas antigas morreram com o canal
    const canal = await this.abrirCanalDePublicacao(model);

    const { exchange, maxTentativas, logger } = this.opcoes;
    for (const { fila, bindings } of this.consumidores)
      await declararFilas(model, canal, { fila, bindings, exchange, maxTentativas }, logger);
    this.canalDePublicacao = canal;

    for (const consumidor of this.consumidores) await this.iniciarConsumo(model, consumidor);
  }

  /**
   * Canal de publicação com confirmação. Se o broker fechar só este canal (uma
   * publicação recusada, por exemplo), a conexão segue de pé e a recuperação da
   * amqplib não age: sem reabrir aqui, toda publicação falharia para sempre. Até
   * reabrir, `conectado` é falso e a sonda de prontidão tira o pod do balanceamento.
   */
  private async abrirCanalDePublicacao(model: ChannelModel): Promise<ConfirmChannel> {
    const canal = await model.createConfirmChannel();
    canal.on('return', (devolvida: ConsumeMessage) => {
      if (devolvida.properties.messageId) this.devolvidas.add(devolvida.properties.messageId);
    });
    canal.on('error', (erro: Error) => this.registrarCanalPerdido('publicação', erro));
    canal.on('close', () => {
      if (this.canalDePublicacao === canal) this.canalDePublicacao = null;
      this.agendarReabertura(model, async () => {
        this.canalDePublicacao = await this.abrirCanalDePublicacao(model);
      });
    });
    await canal.assertExchange(this.opcoes.exchange, 'topic', { durable: true });
    return canal;
  }

  /**
   * Abre o canal de consumo de um consumidor. Se o broker fechar o canal com a
   * conexão de pé (o `consumer_timeout` de um tratamento lento, por exemplo), ele
   * é reaberto: sem isso o worker pararia de consumir e continuaria "pronto".
   */
  private async iniciarConsumo(model: ChannelModel, consumidor: Consumidor): Promise<void> {
    if (!this.consumindo) return; // reconexão durante o encerramento: não volta a consumir
    const canal = await model.createChannel();
    canal.on('error', (erro: Error) => this.registrarCanalPerdido(consumidor.fila, erro));
    canal.on('close', () => {
      const posicao = this.assinaturas.findIndex((assinatura) => assinatura.canal === canal);
      if (posicao >= 0) this.assinaturas.splice(posicao, 1);
      if (this.consumindo)
        this.agendarReabertura(model, () => this.iniciarConsumo(model, consumidor));
    });
    await canal.prefetch(consumidor.prefetch ?? 10);

    const { consumerTag } = await canal.consume(consumidor.fila, (entrega) => {
      // `null`: o broker cancelou o consumo (fila apagada, por exemplo). Fechar o
      // canal leva à reabertura, que volta a consumir assim que a fila existir.
      if (!entrega) {
        if (this.consumindo) void canal.close().catch(() => {});
        return;
      }
      // Última barreira: `receber` já trata os próprios erros, mas uma rejeição
      // que escapasse daqui viraria "unhandled rejection" e derrubaria o processo.
      const tratamento = this.receber(canal, consumidor, entrega).catch((erro: unknown) =>
        this.opcoes.logger.error(
          { evento: 'consumo_falhou', fila: consumidor.fila, erro: mensagemDe(erro) },
          'erro inesperado ao tratar a mensagem',
        ),
      );
      this.emAndamento.set(tratamento, Date.now());
      void tratamento.finally(() => this.emAndamento.delete(tratamento));
    });
    this.assinaturas.push({ canal, tag: consumerTag });

    // `pararDeConsumir` pode ter rodado enquanto o `consume` acima esperava o broker,
    // e não viu esta assinatura: cancela agora. Ela fica na lista para o encerramento
    // fechar o canal, e o que chegou nesse intervalo está em `emAndamento`, que o
    // encerramento também espera.
    if (!this.consumindo) await canal.cancel(consumerTag).catch(() => {});
  }

  /**
   * Reabre um canal que o broker fechou. Desiste se a conexão mudou (a
   * recuperação da amqplib recria tudo em `configurar`) ou se o worker está
   * encerrando; se a reabertura falhar, tenta de novo mais tarde.
   */
  private agendarReabertura(model: ChannelModel, abrir: () => Promise<void>): void {
    const tentar = () => {
      if (this.encerrado || model !== this.model) return;
      abrir().catch((erro: unknown) => {
        this.opcoes.logger.warn(
          { evento: 'canal_nao_reaberto', erro: mensagemDe(erro) },
          'não foi possível reabrir o canal; tentando de novo',
        );
        setTimeout(tentar, ATRASO_PARA_REABRIR_CANAL_MS).unref();
      });
    };
    // `unref`: um canal por reabrir não segura o processo vivo no encerramento.
    setTimeout(tentar, ATRASO_PARA_REABRIR_CANAL_MS).unref();
  }

  private registrarCanalPerdido(canal: string, erro: Error): void {
    this.opcoes.logger.warn(
      { evento: 'canal_fechado_pelo_broker', canal, erro: erro.message },
      'o broker fechou um canal; ele será reaberto',
    );
  }

  private async receber(canal: Channel, consumidor: Consumidor, entrega: ConsumeMessage) {
    const { logger } = this.opcoes;
    const cabecalhos = (entrega.properties.headers ?? {}) as Record<string, unknown>;
    const entregaAtual = contextoDaEntrega(cabecalhos, this.opcoes.maxTentativas);
    const contexto = {
      fila: consumidor.fila,
      mensagemId: String(entrega.properties.messageId ?? ''),
      tipoMensagem: String(entrega.properties.type ?? entrega.fields.routingKey),
      videoId: String(entrega.properties.correlationId ?? ''),
      tentativa: entregaAtual.tentativa,
    };

    // O tratamento fica separado do ack: se o tratamento deu certo e só o ack
    // falhou (canal caiu), isso não é erro da mensagem e ela não deve ir para a
    // retentativa. O broker a reentrega e a idempotência do consumidor absorve.
    let erroDoTratamento: unknown;
    let tratou = false;
    try {
      // Antes de ler o corpo: uma mensagem de remetente desconhecido não chega ao caso de uso.
      // O próprio worker também é aceito porque a mensagem que volta da fila de
      // retentativa foi republicada por ele (ver `reencaminhar`).
      conferirRemetente(
        consumidor.remetente === undefined
          ? undefined
          : [consumidor.remetente, this.usuarioProprio],
        entrega.properties.userId,
      );
      await consumidor.tratar(lerCorpo(entrega), entregaAtual);
      tratou = true;
    } catch (erro) {
      erroDoTratamento = erro;
    }

    if (tratou) {
      this.confirmar(canal, entrega, contexto);
      return;
    }

    const erro = erroDoTratamento;
    const paraRetentativa = destinoDaFalha(erro, entregaAtual) === 'retentativa';
    const destino = paraRetentativa
      ? filaDeRetentativa(consumidor.fila)
      : filaDeMortas(consumidor.fila);

    const proximosCabecalhos: Record<string, unknown> = {
      ...cabecalhos,
      [CABECALHO_TENTATIVAS]: entregaAtual.tentativa + 1,
      'x-ultimo-erro': resumoDoErro(erro),
    };
    // O contador de entregas é desta cópia na fila principal e já está somado em
    // `tentativa`; levado adiante, seria somado de novo quando a cópia voltasse.
    delete proximosCabecalhos[CABECALHO_ENTREGAS];

    try {
      const atrasoMs = paraRetentativa ? this.opcoes.atrasoRetentativaMs : undefined;
      await this.reencaminhar(destino, entrega, proximosCabecalhos, atrasoMs);
    } catch {
      // Sem como reencaminhar (broker fora do ar): devolve a mensagem para a fila.
      this.devolver(canal, entrega, contexto);
      return;
    }
    // Se este ack falhar, a cópia já está na retentativa/DLQ e o broker ainda
    // reentrega a original: duplicata que a idempotência absorve.
    this.confirmar(canal, entrega, contexto);

    const registro = { evento: 'mensagem_falhou', ...contexto, destino, erro: mensagemDe(erro) };
    if (paraRetentativa) logger.warn(registro, 'mensagem agendada para nova tentativa');
    else logger.error(registro, 'mensagem enviada para a fila de mortas');
  }

  /**
   * `ack` que não lança. Com o canal fechado, a amqplib lança
   * `IllegalOperationError`; nesse caso o broker já considera a mensagem não
   * confirmada e vai reentregá-la, então basta registrar.
   */
  private confirmar(canal: Channel, entrega: ConsumeMessage, contexto: object): void {
    try {
      canal.ack(entrega);
    } catch (erro) {
      this.registrarCanalFechado('ack', contexto, erro);
    }
  }

  /** `nack` com devolução à fila que não lança (mesmo motivo de `confirmar`). */
  private devolver(canal: Channel, entrega: ConsumeMessage, contexto: object): void {
    try {
      canal.nack(entrega, false, true);
    } catch (erro) {
      this.registrarCanalFechado('nack', contexto, erro);
    }
  }

  private registrarCanalFechado(operacao: string, contexto: object, erro: unknown): void {
    this.opcoes.logger.warn(
      {
        evento: 'canal_fechado',
        operacao,
        ...contexto,
        erro: mensagemDe(erro),
      },
      'canal fechado antes da confirmação; o broker vai reentregar a mensagem',
    );
  }

  /**
   * Publica a cópia da mensagem na retentativa ou na DLQ. `atrasoMs` vira a
   * expiração da própria mensagem: expirada, ela volta para a fila principal.
   */
  private async reencaminhar(
    fila: string,
    entrega: ConsumeMessage,
    cabecalhos: Record<string, unknown>,
    atrasoMs?: number,
  ): Promise<void> {
    const canal = this.canalDePublicacao;
    if (!canal) throw new Error('RabbitMQ indisponível');
    await new Promise<void>((resolve, reject) => {
      canal.sendToQueue(
        fila,
        entrega.content,
        {
          ...entrega.properties,
          persistent: true,
          headers: cabecalhos,
          // Atraso por mensagem, não por fila: mudar MENSAGERIA_ATRASO_RETENTATIVA_MS
          // não exige recriar a fila. Na DLQ, sem expiração nenhuma.
          expiration: atrasoMs === undefined ? undefined : String(atrasoMs),
          // O `user-id` original (o da API) não pode ser copiado: o broker recusa
          // publicação com `user-id` diferente do usuário da conexão e fecha o canal.
          // O worker assina com o próprio usuário, que `receber` também aceita.
          userId: this.usuarioProprio,
        },
        (erro) =>
          erro ? reject(erro instanceof Error ? erro : new Error(String(erro))) : resolve(),
      );
    });
  }
}
