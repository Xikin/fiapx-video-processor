import { z } from 'zod';

/**
 * Contratos das mensagens trocadas com a fiapx-video-api pelo exchange
 * `fiapx.videos` (topic). Cópia fiel de `src/domain/mensageria/contratos.ts` da
 * API: os dois lados validam com os mesmos schemas, e qualquer mudança aqui
 * precisa de uma nova `versao` lá e cá. O teste `contratos.test.ts` fixa os
 * exemplos que a API publica e aceita.
 */
export const EXCHANGE_VIDEOS = 'fiapx.videos';
export const ORIGEM_WORKER = 'fiapx-video-processor';

export const TIPOS = {
  ENVIADO: 'video.enviado',
  PROCESSAMENTO_INICIADO: 'video.processamento-iniciado',
  PROCESSADO: 'video.processado',
  FALHOU: 'video.falhou',
} as const;

const envelope = <T extends string, D extends z.ZodTypeAny>(tipo: T, dados: D) =>
  z.object({
    id: z.string().uuid(),
    tipo: z.literal(tipo),
    versao: z.literal(1),
    videoId: z.string().uuid(),
    origem: z.string().min(1),
    ocorridaEm: z.string().datetime(),
    dados,
  });

export const videoEnviadoSchema = envelope(
  TIPOS.ENVIADO,
  z.object({
    usuarioId: z.string().min(1),
    chaveVideo: z.string().min(1),
    nomeArquivo: z.string().min(1),
    contentType: z.string().min(1),
    tamanhoBytes: z.number().int().positive(),
  }),
);

export const processamentoIniciadoSchema = envelope(
  TIPOS.PROCESSAMENTO_INICIADO,
  z.object({}).passthrough(),
);

export const videoProcessadoSchema = envelope(
  TIPOS.PROCESSADO,
  z.object({
    chaveZip: z.string().min(1),
    totalFrames: z.number().int().nonnegative(),
  }),
);

export const videoFalhouSchema = envelope(TIPOS.FALHOU, z.object({ motivo: z.string().min(1) }));

export type VideoEnviado = z.infer<typeof videoEnviadoSchema>;
export type ProcessamentoIniciado = z.infer<typeof processamentoIniciadoSchema>;
export type VideoProcessado = z.infer<typeof videoProcessadoSchema>;
export type VideoFalhou = z.infer<typeof videoFalhouSchema>;
export type ResultadoDoWorker = ProcessamentoIniciado | VideoProcessado | VideoFalhou;

/** Mensagem que não deve ser tentada de novo: vai direto para a fila de mortas. */
export class MensagemInvalidaError extends Error {
  constructor(motivo: string) {
    super(motivo);
    this.name = 'MensagemInvalidaError';
  }
}

export function lerVideoEnviado(bruto: unknown): VideoEnviado {
  const resultado = videoEnviadoSchema.safeParse(bruto);
  if (!resultado.success)
    throw new MensagemInvalidaError(
      `mensagem fora do contrato: ${resultado.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
    );
  const mensagem = resultado.data;
  // A chave vem da API, mas o worker só lê o que é de vídeo: nunca outro prefixo do bucket.
  if (!chaveDeVideoValida(mensagem.dados.chaveVideo))
    throw new MensagemInvalidaError('mensagem fora do contrato: dados.chaveVideo fora de videos/');
  return mensagem;
}

/** Mesmos caracteres que a API aceita no `sub` do token (o id do usuário vira pasta). */
const SEGMENTO_SEGURO = /^[A-Za-z0-9._:-]+$/;

/** `videos/<usuario>/<videoId>/<arquivo>`, sem `.`/`..` nem caracteres estranhos. */
export function chaveDeVideoValida(chave: string): boolean {
  if (chave.length > 1024 || !chave.startsWith('videos/')) return false;
  const segmentos = chave.slice('videos/'.length).split('/');
  return (
    segmentos.length >= 2 &&
    segmentos.every((s) => SEGMENTO_SEGURO.test(s) && s !== '.' && s !== '..')
  );
}

/** Pasta do bucket onde ficam os zips; a API só assina download sob ela (ver `chaveZipPertenceAoVideo`). */
export const PREFIXO_ZIPS = 'zips/';

/**
 * Chave determinística do zip: a mesma mensagem processada duas vezes grava no
 * mesmo lugar, e a API aceita porque o `videoId` é uma das pastas do caminho.
 */
export function chaveDoZip(videoId: string): string {
  return `${PREFIXO_ZIPS}${videoId}/frames.zip`;
}
