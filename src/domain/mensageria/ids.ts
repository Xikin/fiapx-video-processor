import { createHash } from 'node:crypto';

/** Namespace próprio do FIAP X para os UUIDs v5 das mensagens do worker. */
export const NAMESPACE_FIAPX = '6f1c2b0e-7a43-4c6e-9b1d-3f8a2e5d9c10';

/**
 * UUID versão 5 (RFC 9562, SHA-1 sobre namespace + nome).
 *
 * O worker deriva o id de cada mensagem que publica do id da mensagem recebida
 * e do tipo do resultado. Assim, se o mesmo `video.enviado` for processado duas
 * vezes (reentrega do broker, pod que caiu no meio), os resultados saem com os
 * mesmos ids e a tabela de idempotência da API descarta a duplicata.
 */
export function uuidV5(nome: string, namespace: string = NAMESPACE_FIAPX): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  if (ns.length !== 16) throw new Error('namespace precisa ser um UUID');
  const hash = createHash('sha1').update(ns).update(nome, 'utf8').digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; // versão 5
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variante RFC 4122
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
