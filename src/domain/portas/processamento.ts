export interface ExtratorDeFrames {
  /**
   * Extrai os frames de `video` como PNG dentro de `pastaSaida` e devolve
   * quantos foram gerados. Lança `VideoInvalidoError` se o vídeo não puder ser lido.
   */
  extrair(video: string, pastaSaida: string): Promise<number>;
}

export interface Compactador {
  /** Junta os arquivos de `pasta` (sem subpastas) num zip em `destino`. */
  compactar(pasta: string, destino: string): Promise<void>;
}

export interface AreaDeTrabalho {
  caminho(nome: string): string;
  remover(): Promise<void>;
}

export interface AreaTemporaria {
  /** Pasta exclusiva de um processamento, apagada no fim com `remover`. */
  criar(): Promise<AreaDeTrabalho>;
}
