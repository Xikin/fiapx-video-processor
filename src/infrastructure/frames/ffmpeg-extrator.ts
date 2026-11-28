import { spawn } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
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
}

/**
 * Contêineres aceitos na entrada. Mesmos tipos que a API deixa enviar (mp4, mov,
 * avi, mkv, webm). Restringir o demuxer impede que um arquivo disfarçado de
 * vídeo (uma playlist HLS, um `concat`) faça o ffmpeg abrir outros arquivos.
 */
const FORMATOS_ACEITOS = 'mov,mp4,m4a,3gp,3g2,mj2,avi,matroska,webm';

/** Quanto do stderr do ffmpeg guardar para o log (o fim é o que explica o erro). */
const LIMITE_STDERR = 4_000;

/**
 * Extrai os frames com o ffmpeg, como no projeto base
 * (`ffmpeg -i video -vf fps=1 frame_%04d.png`), com algumas proteções:
 * - argumentos em lista, sem shell: o nome do arquivo nunca vira comando;
 * - só o protocolo `file` e só os demuxers de vídeo esperados;
 * - teto de frames e tempo limite.
 */
export class FfmpegExtrator implements ExtratorDeFrames {
  constructor(private readonly opcoes: OpcoesFfmpeg) {}

  async extrair(video: string, pastaSaida: string): Promise<number> {
    await mkdir(pastaSaida, { recursive: true, mode: 0o700 });
    const argumentos = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-protocol_whitelist',
      'file',
      '-format_whitelist',
      FORMATOS_ACEITOS,
      '-i',
      video,
      '-map',
      '0:v:0',
      '-vf',
      `fps=${this.opcoes.fps}`,
      '-frames:v',
      String(this.opcoes.maximoDeFrames),
      path.join(pastaSaida, 'frame_%04d.png'),
    ];

    await this.executar(argumentos);
    const arquivos = await readdir(pastaSaida);
    return arquivos.filter((nome) => nome.endsWith('.png')).length;
  }

  private executar(argumentos: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const processo = spawn(this.opcoes.binario, argumentos, {
        stdio: ['ignore', 'ignore', 'pipe'],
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
        reject(new Error(`não foi possível executar o ffmpeg: ${erro.message}`));
      });

      processo.on('close', (codigo) => {
        clearTimeout(relogio);
        if (estourou)
          return reject(
            new VideoInvalidoError(
              'O processamento do vídeo passou do tempo máximo.',
              `ffmpeg morto após ${this.opcoes.tempoLimiteMs} ms`,
            ),
          );
        if (codigo !== 0)
          return reject(
            new VideoInvalidoError(
              'Não foi possível ler o vídeo. O arquivo pode estar corrompido ou num formato não suportado.',
              `ffmpeg saiu com ${codigo}: ${stderr.trim()}`,
            ),
          );
        resolve();
      });
    });
  }
}
