import type { Logger } from '../../src/domain/portas/logger';
import type { Armazenamento } from '../../src/domain/portas/armazenamento';
import type {
  AreaDeTrabalho,
  AreaTemporaria,
  Compactador,
  ConteudoEmFluxo,
  ExtratorDeFrames,
} from '../../src/domain/portas/processamento';
import type { PublicadorDeMensagens } from '../../src/domain/portas/publicador';
import type { Relogio } from '../../src/domain/portas/relogio';

export class LoggerEspiao implements Logger {
  readonly registros: { nivel: string; obj: object; msg?: string }[] = [];
  info = (obj: object, msg?: string) => void this.registros.push({ nivel: 'info', obj, msg });
  warn = (obj: object, msg?: string) => void this.registros.push({ nivel: 'warn', obj, msg });
  error = (obj: object, msg?: string) => void this.registros.push({ nivel: 'error', obj, msg });
  eventos(nivel?: string) {
    return this.registros
      .filter((r) => !nivel || r.nivel === nivel)
      .map((r) => (r.obj as { evento?: string }).evento);
  }
}

export const AGORA = new Date('2026-12-01T12:00:00.000Z');
export const relogioFixo = (data = AGORA): Relogio => ({ agora: () => data });

export class PublicadorEmMemoria implements PublicadorDeMensagens {
  readonly publicadas: { routingKey: string; mensagem: Record<string, unknown> }[] = [];
  falhar: Error | null = null;
  async publicar(routingKey: string, mensagem: { id: string; tipo: string; videoId: string }) {
    if (this.falhar) throw this.falhar;
    this.publicadas.push({ routingKey, mensagem: mensagem as unknown as Record<string, unknown> });
  }
  tipos() {
    return this.publicadas.map((p) => p.routingKey);
  }
}

export class ArmazenamentoEmMemoria implements Armazenamento {
  readonly objetos = new Map<string, { conteudo?: string; totalFrames?: number }>();
  readonly baixados: { chave: string; destino: string; limiteBytes: number }[] = [];
  falharAoBaixar: Error | null = null;
  falharAoEnviar: Error | null = null;
  falharAoConsultar: Error | null = null;

  async baixar(chave: string, destino: string, limiteBytes: number) {
    if (this.falharAoBaixar) throw this.falharAoBaixar;
    this.baixados.push({ chave, destino, limiteBytes });
  }
  /** Lê o zip inteiro, como o S3 faria, e guarda o conteúdo como texto. */
  async enviarZip(chave: string, conteudo: ConteudoEmFluxo, totalFrames: number) {
    if (this.falharAoEnviar) throw this.falharAoEnviar;
    const partes: Uint8Array[] = [];
    for await (const parte of conteudo) partes.push(parte);
    this.objetos.set(chave, { conteudo: Buffer.concat(partes).toString(), totalFrames });
  }
  async totalDeFramesDoZip(chave: string) {
    if (this.falharAoConsultar) throw this.falharAoConsultar;
    return this.objetos.get(chave)?.totalFrames ?? null;
  }
}

/**
 * Resultado da extração. `'esperar o sinal'` imita um ffmpeg lento: só termina
 * quando o sinal é disparado, rejeitando com o motivo, como o adaptador real.
 */
type ResultadoDaExtracao = number | Error | 'esperar o sinal';

export class ExtratorFalso implements ExtratorDeFrames {
  chamadas = 0;
  constructor(public resultado: ResultadoDaExtracao = 3) {}
  async extrair(_video: string, _pasta: string, sinal?: AbortSignal) {
    this.chamadas++;
    if (this.resultado === 'esperar o sinal')
      return new Promise<number>((_resolve, reject) =>
        sinal?.addEventListener('abort', () => reject(sinal.reason), { once: true }),
      );
    if (this.resultado instanceof Error) throw this.resultado;
    return this.resultado;
  }
}

export class CompactadorFalso implements Compactador {
  readonly chamadas: { pasta: string; sinal?: AbortSignal }[] = [];
  /** Zip falso: um texto que identifica a pasta compactada. */
  async compactar(pasta: string, sinal?: AbortSignal): Promise<ConteudoEmFluxo> {
    this.chamadas.push({ pasta, sinal });
    return (async function* () {
      yield Buffer.from(`zip-de:${pasta}`);
    })();
  }
}

export class AreaTemporariaFalsa implements AreaTemporaria {
  criadas = 0;
  removidas = 0;
  falharAoRemover = false;
  async criar(): Promise<AreaDeTrabalho> {
    const n = ++this.criadas;
    return {
      caminho: (nome) => `/tmp/area-${n}/${nome}`,
      remover: async () => {
        if (this.falharAoRemover) throw new Error('disco ocupado');
        this.removidas++;
      },
    };
  }
}
