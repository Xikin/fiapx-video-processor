import { TIPOS, type VideoEnviado } from '../../src/domain/mensageria/contratos';

export const VIDEO_ID = '11111111-1111-4111-8111-111111111111';
export const MENSAGEM_ID = '22222222-2222-4222-8222-222222222222';

/** Um `video.enviado` como a fiapx-video-api publica. */
export function videoEnviado(sobrescrever: Partial<VideoEnviado> = {}): VideoEnviado {
  return {
    id: MENSAGEM_ID,
    tipo: TIPOS.ENVIADO,
    versao: 1,
    videoId: VIDEO_ID,
    origem: 'fiapx-video-api',
    ocorridaEm: '2026-12-01T11:59:00.000Z',
    dados: {
      usuarioId: 'usuario-1',
      chaveVideo: `videos/usuario-1/${VIDEO_ID}/ferias.mp4`,
      nomeArquivo: 'ferias.mp4',
      contentType: 'video/mp4',
      tamanhoBytes: 1024,
    },
    ...sobrescrever,
  };
}
