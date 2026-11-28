import 'dotenv/config';
import { z } from 'zod';

const booleano = (padrao: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(padrao)
    .transform((v) => v === 'true');

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /** Porta das sondas de saúde do Kubernetes (`/health` e `/health/ready`). */
  PORTA_SAUDE: z.coerce.number().int().positive().default(3001),

  RABBITMQ_URL: z.string().url(),
  MENSAGERIA_MAX_TENTATIVAS: z.coerce.number().int().positive().default(3),
  MENSAGERIA_ATRASO_RETENTATIVA_MS: z.coerce.number().int().positive().default(10_000),
  /** Vídeos processados ao mesmo tempo por pod (prefetch). A escala vem do KEDA (ADR 0004). */
  WORKER_CONCORRENCIA: z.coerce.number().int().positive().max(8).default(1),
  /** Quanto o encerramento espera o vídeo em andamento antes de devolvê-lo à fila. */
  ENCERRAMENTO_LIMITE_MS: z.coerce.number().int().positive().default(25_000),

  AWS_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ENDPOINT: z.string().url().optional(),
  S3_FORCE_PATH_STYLE: booleano('false'),

  FFMPEG_PATH: z.string().default('ffmpeg'),
  FRAMES_POR_SEGUNDO: z.coerce.number().positive().max(30).default(1),
  FRAMES_MAXIMO: z.coerce.number().int().positive().default(3_600),
  PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS: z.coerce.number().int().positive().default(900),
  VIDEO_TAMANHO_MAXIMO_MB: z.coerce.number().int().positive().default(500),
  /** Onde ficam as pastas temporárias de cada vídeo (um emptyDir no Kubernetes). */
  PASTA_TEMPORARIA: z.string().default('/tmp'),
});

export type Env = z.infer<typeof envSchema>;

export function carregarEnv(fonte: NodeJS.ProcessEnv = process.env): Env {
  const resultado = envSchema.safeParse(fonte);
  if (!resultado.success) {
    const problemas = resultado.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Configuração inválida: ${problemas.join('; ')}`);
  }
  return resultado.data;
}
