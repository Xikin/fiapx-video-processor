import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AreaTemporariaLocal } from '../../src/infrastructure/temporario/area-temporaria-local';

describe('AreaTemporariaLocal', () => {
  it('cria uma pasta por processamento e apaga tudo no fim', async () => {
    const raiz = await mkdtemp(path.join(tmpdir(), 'raiz-'));
    const area = await new AreaTemporariaLocal(raiz).criar();
    const arquivo = area.caminho('video');
    expect(path.dirname(path.dirname(arquivo))).toBe(raiz);
    await writeFile(arquivo, 'x');

    await area.remover();
    expect(existsSync(path.dirname(arquivo))).toBe(false);
  });

  it('funciona com raiz relativa (PASTA_TEMPORARIA=./tmp)', async () => {
    const raiz = path.relative(process.cwd(), await mkdtemp(path.join(tmpdir(), 'relativa-')));
    expect(path.isAbsolute(raiz)).toBe(false);

    const area = await new AreaTemporariaLocal(raiz).criar();
    const arquivo = area.caminho('video');
    expect(path.isAbsolute(arquivo)).toBe(true);
    await writeFile(arquivo, 'x');
    await area.remover();
  });

  it('nunca devolve caminho fora da pasta', async () => {
    const area = await new AreaTemporariaLocal(tmpdir()).criar();
    expect(() => area.caminho('../fora')).toThrow('nome inválido');
    expect(() => area.caminho('sub/pasta')).toThrow('nome inválido');
    await area.remover();
  });
});
