import type { Logger } from '../../src/domain/portas/logger';
import type { Armazenamento } from '../../src/domain/portas/armazenamento';
import type {
  AreaDeTrabalho,
  AreaTemporaria,
  Compactador,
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
  readonly objetos = new Map<string, { origem?: string; totalFrames?: number }>();
  readonly baixados: { chave: string; destino: string; limiteBytes: number }[] = [];
  falharAoBaixar: Error | null = null;
  falharAoEnviar: Error | null = null;

  async baixar(chave: string, destino: string, limiteBytes: number) {
    if (this.falharAoBaixar) throw this.falharAoBaixar;
    this.baixados.push({ chave, destino, limiteBytes });
  }
  async enviarZip(chave: string, origem: string, totalFrames: number) {
    if (this.falharAoEnviar) throw this.falharAoEnviar;
    this.objetos.set(chave, { origem, totalFrames });
  }
  async totalDeFramesDoZip(chave: string) {
    return this.objetos.get(chave)?.totalFrames ?? null;
  }
}

export class ExtratorFalso implements ExtratorDeFrames {
  chamadas = 0;
  constructor(public resultado: number | Error = 3) {}
  async extrair() {
    this.chamadas++;
    if (this.resultado instanceof Error) throw this.resultado;
    return this.resultado;
  }
}

export class CompactadorFalso implements Compactador {
  readonly chamadas: { pasta: string; destino: string }[] = [];
  async compactar(pasta: string, destino: string) {
    this.chamadas.push({ pasta, destino });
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
