import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LIMITES_DO_SERVIDOR_DE_SAUDE, criarServidorDeSaude } from '../../src/presentation/saude';

let fechar: (() => void) | undefined;
afterEach(() => fechar?.());

async function subir(pronto: boolean, vivo = true) {
  const servidor = criarServidorDeSaude({ pronto: () => pronto, vivo: () => vivo });
  servidor.listen(0, '127.0.0.1');
  await once(servidor, 'listening');
  fechar = () => servidor.close();
  const { port } = servidor.address() as AddressInfo;
  return (caminho: string, metodo = 'GET', cabecalhos: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${caminho}`, { method: metodo, headers: cabecalhos });
}

describe('servidor de saúde', () => {
  it('/health responde 200 enquanto vivo, mesmo sem o broker', async () => {
    const chamar = await subir(false);
    const resposta = await chamar('/health');
    expect(resposta.status).toBe(200);
    expect(resposta.headers.get('cache-control')).toBe('no-store');
  });

  it('/health responde 503 com um tratamento preso além do prazo', async () => {
    const resposta = await (await subir(true, false))('/health');
    expect(resposta.status).toBe(503);
    expect(await resposta.json()).toEqual({ status: 'tratamento_preso' });
  });

  it('/health/ready depende da conexão com o broker', async () => {
    expect((await (await subir(true))('/health/ready')).status).toBe(200);
    fechar?.();
    expect((await (await subir(false))('/health/ready')).status).toBe(503);
  });

  it('usa prazos curtos para não segurar conexões lentas', () => {
    const servidor = criarServidorDeSaude({ pronto: () => true, vivo: () => true });
    expect(servidor.headersTimeout).toBe(LIMITES_DO_SERVIDOR_DE_SAUDE.headersTimeout);
    expect(servidor.requestTimeout).toBe(LIMITES_DO_SERVIDOR_DE_SAUDE.requestTimeout);
  });

  it('cabeçalho grande demais é recusado com 431', async () => {
    const chamar = await subir(true);
    const enchimento = 'x'.repeat(LIMITES_DO_SERVIDOR_DE_SAUDE.maxHeaderSize);
    const resposta = await chamar('/health', 'GET', { 'x-enchimento': enchimento });
    expect(resposta.status).toBe(431);
  });

  it('outros caminhos e métodos', async () => {
    const chamar = await subir(true);
    expect((await chamar('/qualquer')).status).toBe(404);
    expect((await chamar('/health', 'POST')).status).toBe(405);
  });
});
