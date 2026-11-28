import { createServer, type Server } from 'node:http';

export interface EstadoDoWorker {
  /** Pronto para receber vídeos: conectado ao broker (sonda de prontidão). */
  pronto(): boolean;
  /**
   * Vivo: nenhum tratamento passou muito do prazo total (sonda de vida). Um
   * tratamento além do prazo indica algo preso que ignorou o cancelamento; o
   * Kubernetes reinicia o pod, e a mensagem volta para a fila.
   */
  vivo(): boolean;
}

/**
 * Limites do servidor de saúde. As sondas do kubelet mandam uma requisição
 * pequena e respondem em milissegundos; os padrões do Node (60 s para os
 * cabeçalhos, 300 s para a requisição, 16 KB de cabeçalho) só ajudariam quem
 * quisesse prender conexões abertas (slowloris) e ocupar o processo do worker.
 */
export const LIMITES_DO_SERVIDOR_DE_SAUDE = {
  headersTimeout: 5_000,
  requestTimeout: 5_000,
  maxHeaderSize: 8 * 1024,
} as const;

/**
 * Sondas do Kubernetes. O worker não tem API HTTP; este servidor mínimo só
 * responde `GET /health` (vivo, sem tratamento preso) e `GET /health/ready`
 * (conectado ao RabbitMQ).
 */
export function criarServidorDeSaude(estado: EstadoDoWorker): Server {
  return createServer({ ...LIMITES_DO_SERVIDOR_DE_SAUDE }, (req, res) => {
    const responder = (status: number, corpo: object) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(corpo));
    };

    if (req.method !== 'GET') return responder(405, { status: 'metodo_nao_permitido' });
    if (req.url === '/health')
      return estado.vivo()
        ? responder(200, { status: 'ok' })
        : responder(503, { status: 'tratamento_preso' });
    if (req.url === '/health/ready')
      return estado.pronto()
        ? responder(200, { status: 'pronto' })
        : responder(503, { status: 'sem_conexao_com_o_broker' });
    return responder(404, { status: 'nao_encontrado' });
  });
}
