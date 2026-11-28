import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AreaDeTrabalho, AreaTemporaria } from '../../domain/portas/processamento';

/**
 * Cada vídeo ganha uma pasta própria dentro de `raiz` (um `emptyDir` no
 * Kubernetes), apagada no fim mesmo quando o processamento falha.
 */
export class AreaTemporariaLocal implements AreaTemporaria {
  constructor(private readonly raiz: string) {}

  async criar(): Promise<AreaDeTrabalho> {
    // Caminho absoluto: com uma raiz relativa (PASTA_TEMPORARIA=./tmp), o `mkdtemp`
    // devolve um caminho relativo, o `resolve` abaixo devolve um absoluto, e a
    // comparação dos dois recusaria todo nome, falhando todo vídeo.
    const pasta = path.resolve(await mkdtemp(path.join(this.raiz, 'fiapx-')));
    return {
      caminho: (nome) => {
        // Os nomes vêm do próprio worker, mas a área nunca entrega caminho fora da pasta.
        const destino = path.resolve(pasta, nome);
        if (path.dirname(destino) !== pasta) throw new Error(`nome inválido: ${nome}`);
        return destino;
      },
      remover: () => rm(pasta, { recursive: true, force: true }),
    };
  }
}
