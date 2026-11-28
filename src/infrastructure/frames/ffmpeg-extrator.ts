import { spawn } from 'node:child_process';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { VideoInvalidoError } from '../../domain/erros';
import type { ExtratorDeFrames } from '../../domain/portas/processamento';

export interface OpcoesFfmpeg {
  /** Caminho do executável; no contêiner é o binário estático em /usr/local/bin. */
  binario: string;
  /** Frames por segundo extraídos (o projeto base usa 1). */
  fps: number;
  /** Teto de frames por vídeo, para um vídeo muito longo não encher o disco. */
  maximoDeFrames: number;
  /** Tempo máximo do ffmpeg; acima disso o processo é morto e o vídeo falha. */
  tempoLimiteMs: number;
  /**
   * Maior quadro aceito, em pixels (largura × altura). Sem teto, um vídeo pequeno
   * com resolução absurda (16384×16384) faz cada PNG ocupar centenas de MB e
   * esgota a memória e o disco do pod antes do `maximoDeFrames` agir.
   */
  maximoDePixels: number;
  /**
   * Threads do decodificador e do encoder PNG. Ausente, o ffmpeg conta os
   * núcleos visíveis do nó, não a cota de CPU do pod: num nó de 32 núcleos com
   * `limits.cpu: 2`, abre ~32 threads e o kernel as estrangula. Use o limite do pod.
   */
  threads?: number;
}

/** O que se sabe do ffmpeg quando ele termina. */
export interface SaidaDoFfmpeg {
  codigo: number | null;
  /** Sinal que matou o processo (`SIGKILL` do OOM killer, por exemplo), se houve. */
  sinal: NodeJS.Signals | null;
  stderr: string;
  /** O próprio worker matou o ffmpeg por passar de `tempoLimiteMs`. */
  estourouTempo: boolean;
}

/**
 * Falta de recurso do ambiente (disco, memória, descritores). Não é defeito do
 * vídeo: com disco livre, ou em outro pod, o mesmo arquivo funciona.
 */
const FALTA_DE_RECURSO = /No space left on device|Cannot allocate memory|Too many open files/i;

/**
 * Traduz o fim do ffmpeg num erro, ou `null` se deu certo. A ordem importa: as
 * causas específicas vêm antes do código de saída genérico. `VideoInvalidoError`
 * falha o vídeo em definitivo; `Error` comum é problema do ambiente e volta para
 * retentativa. Errar para o lado do `VideoInvalidoError` mandaria ao usuário
 * "arquivo corrompido" por um vídeo bom.
 */
export function erroDaSaida(
  saida: SaidaDoFfmpeg,
  opcoes: Pick<OpcoesFfmpeg, 'tempoLimiteMs' | 'maximoDePixels'>,
): Error | null {
  const detalhe = saida.stderr.trim();
  if (saida.estourouTempo)
    return new VideoInvalidoError(
      'O processamento do vídeo passou do tempo máximo.',
      `ffmpeg morto após ${opcoes.tempoLimiteMs} ms`,
    );
  // Antes do código de saída: com o quadro recusado o ffmpeg pode sair com 0 e
  // nenhum frame, e o usuário receberia o motivo genérico.
  if (PASSOU_DO_MAXIMO_DE_PIXELS.test(saida.stderr))
    return new VideoInvalidoError(
      'A resolução do vídeo passa do máximo aceito.',
      `limite de ${opcoes.maximoDePixels} pixels: ${detalhe}`,
    );
  if (FALTA_DE_RECURSO.test(saida.stderr))
    return new Error(`ffmpeg sem recurso do ambiente: ${detalhe}`);
  // Sem código de saída: morto por um sinal que não foi o do worker (OOM killer,
  // encerramento do pod). O vídeo pode ser o culpado, mas isso não se sabe daqui;
  // o limite de tentativas da fila cuida do vídeo que derruba o pod sempre.
  if (saida.codigo === null)
    return new Error(`ffmpeg interrompido pelo sinal ${saida.sinal ?? 'desconhecido'}`);
  if (saida.codigo !== 0)
    return new VideoInvalidoError(
      'Não foi possível ler o vídeo. O arquivo pode estar corrompido ou num formato não suportado.',
      `ffmpeg saiu com ${saida.codigo}: ${detalhe}`,
    );
  return null;
}

/**
 * Variáveis que o ffmpeg herda. Só o necessário para achar o binário (PATH) e,
 * no Windows, para carregar DLLs do sistema (SYSTEMROOT). O resto do ambiente
 * do worker (senha do RabbitMQ na RABBITMQ_URL, chaves da AWS) fica de fora: se
 * um vídeo malicioso explorar um bug de decodificação, o processo comprometido
 * não recebe as credenciais de presente.
 */
const VARIAVEIS_PERMITIDAS = new Set(['path', 'systemroot']);

export function ambienteDoFfmpeg(fonte: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const ambiente: NodeJS.ProcessEnv = {};
  // Comparação sem diferenciar maiúsculas: no Windows a variável pode vir como `Path`.
  for (const [nome, valor] of Object.entries(fonte))
    if (valor !== undefined && VARIAVEIS_PERMITIDAS.has(nome.toLowerCase())) ambiente[nome] = valor;
  return ambiente;
}

/**
 * Mensagem que a libavutil escreve quando um quadro passa de `-max_pixels`
 * (`av_image_check_size2`). Detectar o texto deixa o motivo claro para o
 * usuário e cobre o caso em que o ffmpeg só registra o erro e sai com 0.
 */
const PASSOU_DO_MAXIMO_DE_PIXELS = /exceeds specified max pixel count/i;

/**
 * Contêineres aceitos na entrada. Mesmos tipos que a API deixa enviar (mp4, mov,
 * avi, mkv, webm). Restringir o demuxer impede que um arquivo disfarçado de
 * vídeo (uma playlist HLS, um `concat`) faça o ffmpeg abrir outros arquivos.
 */
const FORMATOS_ACEITOS = 'mov,mp4,m4a,3gp,3g2,mj2,avi,matroska,webm';

/**
 * Folga do `-max_pixels` passado ao decodificador. Ele mede o buffer alocado, que
 * é maior que o quadro por causa do alinhamento (um H.264 160×120 aloca 192×120;
 * um 4K, 3872×2176). Sem folga, um vídeo exatamente no limite seria recusado.
 * O limite exato é conferido depois, na largura e altura reais do primeiro PNG.
 */
const FOLGA_DO_DECODIFICADOR = 1.25;

/** Largura e altura do PNG, lidas do cabeçalho IHDR (bytes 16 a 23). */
async function dimensoesDoPng(arquivo: string): Promise<{ largura: number; altura: number }> {
  const descritor = await open(arquivo, 'r');
  try {
    const cabecalho = Buffer.alloc(24);
    await descritor.read(cabecalho, 0, 24, 0);
    return { largura: cabecalho.readUInt32BE(16), altura: cabecalho.readUInt32BE(20) };
  } finally {
    await descritor.close();
  }
}

/** Quanto do stderr do ffmpeg guardar para o log (o fim é o que explica o erro). */
const LIMITE_STDERR = 4_000;

/**
 * Extrai os frames com o ffmpeg, como no projeto base
 * (`ffmpeg -i video -vf fps=1 frame_%04d.png`), com algumas proteções:
 * - argumentos em lista, sem shell: o nome do arquivo nunca vira comando;
 * - só o protocolo `file` e só os demuxers de vídeo esperados;
 * - teto de frames, de resolução e de tempo;
 * - ambiente mínimo, sem as credenciais do worker.
 */
export class FfmpegExtrator implements ExtratorDeFrames {
  constructor(private readonly opcoes: OpcoesFfmpeg) {}

  async extrair(video: string, pastaSaida: string, sinal?: AbortSignal): Promise<number> {
    await mkdir(pastaSaida, { recursive: true, mode: 0o700 });
    const threads =
      this.opcoes.threads === undefined ? [] : ['-threads', String(this.opcoes.threads)];
    const argumentos = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-protocol_whitelist',
      'file',
      '-format_whitelist',
      FORMATOS_ACEITOS,
      // Opção do decodificador (antes do `-i`): recusa o quadro grande demais antes
      // de alocar memória para ele, em vez de descobrir pelo tamanho dos PNGs.
      '-max_pixels',
      String(Math.ceil(this.opcoes.maximoDePixels * FOLGA_DO_DECODIFICADOR)),
      ...threads, // antes do `-i`: threads do decodificador
      '-i',
      video,
      '-map',
      '0:v:0',
      '-vf',
      `fps=${this.opcoes.fps}`,
      '-frames:v',
      String(this.opcoes.maximoDeFrames),
      ...threads, // depois do `-i`: threads do encoder PNG
      path.join(pastaSaida, 'frame_%04d.png'),
    ];

    await this.executar(argumentos, sinal);
    const frames = (await readdir(pastaSaida)).filter((nome) => nome.endsWith('.png')).sort();
    if (frames.length > 0) await this.conferirResolucao(pastaSaida, frames[0]!);
    return frames.length;
  }

  /** Limite exato de resolução, no tamanho real do quadro (ver `FOLGA_DO_DECODIFICADOR`). */
  private async conferirResolucao(pastaSaida: string, primeiro: string): Promise<void> {
    const { largura, altura } = await dimensoesDoPng(path.join(pastaSaida, primeiro));
    if (largura * altura <= this.opcoes.maximoDePixels) return;
    // Não deixa os frames para trás: o vídeo falhou e eles não vão para o zip.
    await rm(pastaSaida, { recursive: true, force: true });
    await mkdir(pastaSaida, { recursive: true, mode: 0o700 });
    throw new VideoInvalidoError(
      'A resolução do vídeo passa do máximo aceito.',
      `${largura}x${altura} > ${this.opcoes.maximoDePixels} pixels`,
    );
  }

  private executar(argumentos: string[], sinal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      // Prazo já esgotado (ou processamento encerrado): nem inicia o ffmpeg.
      if (sinal?.aborted) return reject(sinal.reason);
      const processo = spawn(this.opcoes.binario, argumentos, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: ambienteDoFfmpeg(),
        // Com o sinal disparado, o Node mata o ffmpeg; SIGKILL porque um ffmpeg
        // preso num decodificador pode ignorar o SIGTERM.
        signal: sinal,
        killSignal: 'SIGKILL',
      });
      let stderr = '';
      processo.stderr.setEncoding('utf8');
      processo.stderr.on('data', (parte: string) => {
        stderr = (stderr + parte).slice(-LIMITE_STDERR);
      });

      let estourou = false;
      const relogio = setTimeout(() => {
        estourou = true;
        processo.kill('SIGKILL');
      }, this.opcoes.tempoLimiteMs);

      // Falha ao iniciar (ffmpeg ausente, sem permissão): problema do ambiente, não do vídeo.
      processo.on('error', (erro) => {
        clearTimeout(relogio);
        // Morto pelo sinal: a causa é o cancelamento (o prazo, por exemplo), não o ffmpeg.
        if (sinal?.aborted) return reject(sinal.reason);
        reject(new Error(`não foi possível executar o ffmpeg: ${erro.message}`));
      });

      processo.on('close', (codigo, sinalDeSaida) => {
        clearTimeout(relogio);
        if (sinal?.aborted) return reject(sinal.reason);
        const saida = { codigo, sinal: sinalDeSaida, stderr, estourouTempo: estourou };
        const erro = erroDaSaida(saida, this.opcoes);
        if (erro) reject(erro);
        else resolve();
      });
    });
  }
}
