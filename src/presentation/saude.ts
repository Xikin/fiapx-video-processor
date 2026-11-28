import { createServer, type Server } from 'node:http';

export interface Prontidao {
  /** O worker está pronto quando está conectado ao broker. */
  pronto(): boolean;
}

/**
 * Sondas do Kubernetes. O worker não tem API HTTP; este servidor mínimo só
 * responde `GET /health` (vivo) e `GET /health/ready` (conectado ao RabbitMQ).
 */
export function criarServidorDeSaude(prontidao: Prontidao): Server {
  return createServer((req, res) => {
    const responder = (status: number, corpo: object) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(corpo));
    };

    if (req.method !== 'GET') return responder(405, { status: 'metodo_nao_permitido' });
    if (req.url === '/health') return responder(200, { status: 'ok' });
    if (req.url === '/health/ready')
      return prontidao.pronto()
        ? responder(200, { status: 'pronto' })
        : responder(503, { status: 'sem_conexao_com_o_broker' });
    return responder(404, { status: 'nao_encontrado' });
  });
}
