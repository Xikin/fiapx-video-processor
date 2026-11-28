/**
 * Conteúdo produzido aos poucos (o zip). Tipo da própria linguagem, e não um
 * stream do Node, para o domínio não depender da plataforma; o `Readable` do
 * Node satisfaz este tipo.
 */
export type ConteudoEmFluxo = AsyncIterable<Uint8Array>;

export interface ExtratorDeFrames {
  /**
   * Extrai os frames de `video` como PNG dentro de `pastaSaida` e devolve
   * quantos foram gerados. Lança `VideoInvalidoError` se o vídeo não puder ser lido.
   * `sinal` interrompe a extração (prazo total esgotado ou processamento encerrado).
   */
  extrair(video: string, pastaSaida: string, sinal?: AbortSignal): Promise<number>;
}

export interface Compactador {
  /**
   * Compacta os arquivos de `pasta` (sem subpastas) num zip produzido sob
   * demanda, conforme é lido: nada é gravado em disco. `sinal` interrompe a
   * compactação e libera os arquivos abertos se ninguém terminar de ler.
   */
  compactar(pasta: string, sinal?: AbortSignal): Promise<ConteudoEmFluxo>;
}

export interface AreaDeTrabalho {
  caminho(nome: string): string;
  remover(): Promise<void>;
}

export interface AreaTemporaria {
  /** Pasta exclusiva de um processamento, apagada no fim com `remover`. */
  criar(): Promise<AreaDeTrabalho>;
}
