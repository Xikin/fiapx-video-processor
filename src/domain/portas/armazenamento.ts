export interface Armazenamento {
  /**
   * Baixa o objeto para um arquivo local. Lança `VideoInvalidoError` se ele não
   * existir ou passar de `limiteBytes`.
   */
  baixar(chave: string, destino: string, limiteBytes: number): Promise<void>;
  /** Envia o zip e grava `totalFrames` nos metadados do objeto. */
  enviarZip(chave: string, origem: string, totalFrames: number): Promise<void>;
  /** `totalFrames` de um zip já enviado, ou `null` se ele ainda não existe. */
  totalDeFramesDoZip(chave: string): Promise<number | null>;
}
