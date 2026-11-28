import { MensagemInvalidaError } from '../../domain/mensageria/contratos';
import type { ContextoDeEntrega } from '../../domain/portas/consumo';

/**
 * Política de retentativa do ADR 0009, em funções puras: quantas tentativas uma
 * mensagem já gastou e para onde ela vai quando falha. Fica fora do adaptador
 * do RabbitMQ para ser lida (e testada) sem broker, canais nem casts.
 */

/** Cabeçalho que o worker grava a cada falha tratada (ver `reencaminhar`). */
export const CABECALHO_TENTATIVAS = 'x-tentativas';

/**
 * Cabeçalho que a fila quorum grava a cada reentrega sem ack: o processo caiu
 * (OOM, pod morto) ou o canal fechou no meio do tratamento. O worker nunca
 * chega a ver essas falhas, então só o broker sabe contá-las.
 */
export const CABECALHO_ENTREGAS = 'x-delivery-count';

/**
 * Lê um contador do cabeçalho. Qualquer valor que não seja um inteiro >= 0
 * vale 0: antes, `Number('abc')` dava NaN, `NaN + 1 >= max` nunca era verdade
 * e a mensagem ficava em retentativa para sempre, sem ir para a DLQ.
 */
export function lerTentativa(valor: unknown): number {
  const numero = typeof valor === 'number' ? valor : Number(valor);
  return Number.isSafeInteger(numero) && numero >= 0 ? numero : 0;
}

/**
 * Tentativas já gastas = falhas que o worker tratou (`x-tentativas`) + quedas
 * que só o broker viu (`x-delivery-count`). Sem somar as quedas, um vídeo que
 * derruba o pod voltaria para a fila sem fim, sempre como "primeira tentativa".
 * A cópia que vai para a retentativa é uma mensagem nova, com o contador de
 * entregas zerado; as quedas anteriores já não pesam nela.
 */
export function contextoDaEntrega(
  cabecalhos: Record<string, unknown>,
  maxTentativas: number,
): ContextoDeEntrega {
  const tentativa =
    lerTentativa(cabecalhos[CABECALHO_TENTATIVAS]) + lerTentativa(cabecalhos[CABECALHO_ENTREGAS]);
  return {
    tentativa,
    ultimaTentativa: tentativa + 1 >= maxTentativas,
    tentativasEsgotadas: tentativa >= maxTentativas,
  };
}

export type DestinoDaFalha = 'retentativa' | 'mortas';

/**
 * Para onde vai uma mensagem cujo tratamento falhou. Mensagem fora do contrato
 * vai direto para a fila de mortas: tentar de novo não muda o conteúdo.
 */
export function destinoDaFalha(
  erro: unknown,
  contexto: Pick<ContextoDeEntrega, 'ultimaTentativa'>,
): DestinoDaFalha {
  if (erro instanceof MensagemInvalidaError) return 'mortas';
  return contexto.ultimaTentativa ? 'mortas' : 'retentativa';
}

/** Quanto do erro vai para o cabeçalho `x-ultimo-erro`. */
const LIMITE_DO_RESUMO = 200;

/**
 * Resumo do erro para o cabeçalho `x-ultimo-erro`, que fica visível a quem lê a
 * DLQ. Só a primeira linha (o stderr do ffmpeg e stacks ficam no log, com o
 * `mensagemId` para cruzar) e no máximo 200 caracteres: o suficiente para
 * triagem sem espalhar caminhos internos, chaves e detalhes do ambiente.
 */
export function resumoDoErro(erro: unknown): string {
  const texto = erro instanceof Error ? `${erro.name}: ${erro.message}` : String(erro);
  const primeiraLinha = texto.split('\n', 1)[0] ?? '';
  return primeiraLinha.slice(0, LIMITE_DO_RESUMO);
}
