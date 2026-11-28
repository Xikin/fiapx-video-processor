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
