/**
 * Como uma mensagem chegou ao consumidor. Quem conta as tentativas é a
 * mensageria (infraestrutura); quem decide o que fazer com elas é o caso de
 * uso. Por isso o tipo mora no domínio: as duas camadas dependem dele, e não
 * uma da outra.
 */
export interface ContextoDeEntrega {
  /** Quantas vezes esta mensagem já foi tentada antes (0 na primeira entrega). */
  tentativa: number;
  /** Se falhar agora, a mensagem vai para a fila de mortas em vez de voltar. */
  ultimaTentativa: boolean;
  /**
   * As tentativas já acabaram antes desta entrega: o processo caiu no meio delas
   * (falta de memória, pod morto) e o broker entregou de novo. Processar outra vez
   * provavelmente derrubaria o pod de novo; o consumidor deve só encerrar o caso.
   */
  tentativasEsgotadas: boolean;
}
