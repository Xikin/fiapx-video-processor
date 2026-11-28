import type { ConteudoEmFluxo } from './processamento';

export interface Armazenamento {
  /**
   * Baixa o objeto para um arquivo local. Lança `VideoInvalidoError` se ele não
   * existir ou passar de `limiteBytes`. `sinal` interrompe o download.
   */
  baixar(chave: string, destino: string, limiteBytes: number, sinal?: AbortSignal): Promise<void>;
  /**
   * Envia o zip conforme ele é produzido e grava `totalFrames` nos metadados do
   * objeto. O objeto só aparece no bucket quando o envio termina por inteiro.
   */
  enviarZip(
    chave: string,
    conteudo: ConteudoEmFluxo,
    totalFrames: number,
    sinal?: AbortSignal,
  ): Promise<void>;
  /** `totalFrames` de um zip já enviado, ou `null` se ele ainda não existe. */
  totalDeFramesDoZip(chave: string): Promise<number | null>;
}
