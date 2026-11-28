import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { criarServidorDeSaude } from '../../src/presentation/saude';

let fechar: (() => void) | undefined;
afterEach(() => fechar?.());

async function subir(pronto: boolean) {
  const servidor = criarServidorDeSaude({ pronto: () => pronto });
  servidor.listen(0, '127.0.0.1');
  await once(servidor, 'listening');
  fechar = () => servidor.close();
  const { port } = servidor.address() as AddressInfo;
  return (caminho: string, metodo = 'GET') =>
    fetch(`http://127.0.0.1:${port}${caminho}`, { method: metodo });
}

describe('servidor de saúde', () => {
  it('/health responde 200 sempre', async () => {
    const chamar = await subir(false);
    const resposta = await chamar('/health');
    expect(resposta.status).toBe(200);
    expect(resposta.headers.get('cache-control')).toBe('no-store');
  });

  it('/health/ready depende da conexão com o broker', async () => {
    expect((await (await subir(true))('/health/ready')).status).toBe(200);
    fechar?.();
    expect((await (await subir(false))('/health/ready')).status).toBe(503);
  });

  it('outros caminhos e métodos', async () => {
    const chamar = await subir(true);
    expect((await chamar('/qualquer')).status).toBe(404);
    expect((await chamar('/health', 'POST')).status).toBe(405);
  });
});
