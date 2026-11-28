/**
 * O vídeo em si não pode ser processado (arquivo corrompido, formato não
 * suportado, sem frames, grande demais). Tentar de novo não muda o resultado:
 * o worker publica `video.falhou` na hora, com `motivoParaUsuario` no e-mail.
 */
export class VideoInvalidoError extends Error {
  constructor(
    readonly motivoParaUsuario: string,
    detalhe?: string,
  ) {
    super(detalhe ? `${motivoParaUsuario} (${detalhe})` : motivoParaUsuario);
    this.name = 'VideoInvalidoError';
  }
}

/**
 * O processamento inteiro passou do prazo (`PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS`).
 * É erro de infraestrutura, não do vídeo: o tempo do ffmpeg já tem limite
 * próprio, mais curto, então o que estoura este prazo é download ou envio
 * parado. Vale tentar de novo.
 */
export class PrazoEsgotadoError extends Error {
  constructor(prazoMs: number) {
    super(`processamento passou do prazo total de ${prazoMs} ms`);
    this.name = 'PrazoEsgotadoError';
  }
}
