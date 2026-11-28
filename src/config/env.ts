import 'dotenv/config';
import { z } from 'zod';

const booleano = (padrao: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(padrao)
    .transform((v) => v === 'true');

/**
 * Variável opcional em que o valor vazio conta como ausente. ConfigMaps e
 * modelos de `.env` costumam trazer `S3_ENDPOINT=` para "não usar": sem isso o
 * worker recusaria subir com "Invalid url".
 */
const opcional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

/** Protocolo de uma URL já validada pelo schema (`amqps:`, `https:`...). */
const protocolo = (url: string) => new URL(url).protocol;

/** Cada variável isolada; as regras que cruzam variáveis ficam em `envSchema`. */
const camposDoEnv = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /** Porta das sondas de saúde do Kubernetes (`/health` e `/health/ready`). */
  PORTA_SAUDE: z.coerce.number().int().positive().default(3001),

  RABBITMQ_URL: z.string().url(),
  /**
   * Usuário do RabbitMQ com que a API publica `video.enviado` (propriedade
   * `user-id`, validada pelo broker). Definido, o worker recusa mensagens de
   * qualquer outro remetente. Exige que a API publique com `userId`.
   */
  MENSAGERIA_REMETENTE_API: opcional(z.string().min(1).max(255)),
  MENSAGERIA_MAX_TENTATIVAS: z.coerce.number().int().positive().default(3),
  MENSAGERIA_ATRASO_RETENTATIVA_MS: z.coerce.number().int().positive().default(10_000),
  /** Vídeos processados ao mesmo tempo por pod (prefetch). A escala vem do KEDA (ADR 0004). */
  WORKER_CONCORRENCIA: z.coerce.number().int().positive().max(8).default(1),
  /** Quanto o encerramento espera o vídeo em andamento antes de devolvê-lo à fila. */
  ENCERRAMENTO_LIMITE_MS: z.coerce.number().int().positive().default(25_000),

  AWS_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ENDPOINT: opcional(z.string().url()),
  S3_FORCE_PATH_STYLE: booleano('false'),
  /**
   * Conta AWS (12 dígitos) dona do bucket. Definida, o S3 recusa a operação se o
   * bucket com esse nome for de outra conta (bucket apagado e recriado por terceiros).
   */
  S3_CONTA_DONA: opcional(z.string().regex(/^\d{12}$/, 'precisa ter 12 dígitos')),
  /**
   * Só para ambiente local (Compose, LocalStack): em produção o worker exige
   * `amqps://` e endpoint S3 `https://`, para senha e vídeos não trafegarem às claras.
   */
  PERMITIR_CONEXAO_SEM_TLS: booleano('false'),

  FFMPEG_PATH: z.string().default('ffmpeg'),
  /**
   * Threads do ffmpeg. Defina com o limite de CPU do pod: sem isso o ffmpeg conta
   * os núcleos do nó inteiro e o kernel estrangula as threads excedentes.
   */
  FFMPEG_THREADS: opcional(z.coerce.number().int().min(1).max(64)),
  FRAMES_POR_SEGUNDO: z.coerce.number().positive().max(30).default(1),
  FRAMES_MAXIMO: z.coerce.number().int().positive().default(3_600),
  PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS: z.coerce.number().int().positive().default(900),
  /**
   * Prazo de um vídeo inteiro: download, extração e envio do zip. Maior que o
   * tempo do ffmpeg e menor que o `consumer_timeout` do broker (ver as regras abaixo).
   */
  PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS: z.coerce.number().int().positive().default(1_500),
  /**
   * O `consumer_timeout` configurado no RabbitMQ (padrão do broker: 30 min). Só
   * informa o worker, que não o altera; serve para recusar um prazo total maior.
   */
  MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS: z.coerce.number().int().positive().default(1_800),
  VIDEO_TAMANHO_MAXIMO_MB: z.coerce.number().int().positive().default(500),
  /** Maior quadro aceito, em pixels (largura × altura). Padrão: 4K (3840×2160). */
  VIDEO_PIXELS_MAXIMO: z.coerce
    .number()
    .int()
    .positive()
    .default(3840 * 2160),
  /** Onde ficam as pastas temporárias de cada vídeo (um emptyDir no Kubernetes). */
  PASTA_TEMPORARIA: z.string().default('/tmp'),
});

type CamposDoEnv = z.output<typeof camposDoEnv>;

/** Uma regra entre variáveis que não foi cumprida. */
interface Problema {
  variavel: keyof CamposDoEnv;
  mensagem: string;
}

/**
 * Tempo reservado, depois do prazo total, para publicar o resultado e confirmar
 * a mensagem antes de o broker desistir dela pelo `consumer_timeout`.
 */
export const FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS = 60;

/** Em produção, senha e vídeos não trafegam às claras (ver PERMITIR_CONEXAO_SEM_TLS). */
function problemasDeTls(env: CamposDoEnv): Problema[] {
  if (env.NODE_ENV !== 'production' || env.PERMITIR_CONEXAO_SEM_TLS) return [];
  const problemas: Problema[] = [];
  if (protocolo(env.RABBITMQ_URL) !== 'amqps:')
    problemas.push({
      variavel: 'RABBITMQ_URL',
      mensagem: 'em produção use amqps:// (ou PERMITIR_CONEXAO_SEM_TLS=true só no ambiente local)',
    });
  if (env.S3_ENDPOINT !== undefined && protocolo(env.S3_ENDPOINT) !== 'https:')
    problemas.push({
      variavel: 'S3_ENDPOINT',
      mensagem: 'em produção use https:// (ou PERMITIR_CONEXAO_SEM_TLS=true só no ambiente local)',
    });
  return problemas;
}

/**
 * Os prazos precisam se encaixar: tempo do ffmpeg < prazo total < consumer_timeout.
 * Fora dessa ordem, ou o prazo total corta o ffmpeg antes do limite dele, ou o
 * broker fecha o canal no meio de um vídeo e devolve à fila todas as mensagens
 * em andamento naquele canal, não só a lenta.
 */
function problemasDePrazo(env: CamposDoEnv): Problema[] {
  const problemas: Problema[] = [];
  if (env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS <= env.PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS)
    problemas.push({
      variavel: 'PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS',
      mensagem: 'precisa ser maior que PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS (download e envio)',
    });
  const limite = env.MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS - FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS;
  if (env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS > limite)
    problemas.push({
      variavel: 'PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS',
      mensagem: `precisa ser no máximo ${limite} (MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS - ${FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS})`,
    });
  return problemas;
}

/**
 * Regras que cruzam variáveis. Só rodam quando cada campo já passou na
 * validação individual, então as URLs e os números aqui são válidos.
 */
export const envSchema = camposDoEnv.superRefine((env, ctx) => {
  for (const { variavel, mensagem } of [...problemasDeTls(env), ...problemasDePrazo(env)])
    ctx.addIssue({ code: 'custom', path: [variavel], message: mensagem });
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
