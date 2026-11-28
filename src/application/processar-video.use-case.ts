import {
  ORIGEM_WORKER,
  TIPOS,
  chaveDoZip,
  lerVideoEnviado,
  type ResultadoDoWorker,
  type VideoEnviado,
} from '../domain/mensageria/contratos';
import { uuidV5 } from '../domain/mensageria/ids';
import { VideoInvalidoError } from '../domain/erros';
import type { Armazenamento } from '../domain/portas/armazenamento';
import type { Logger } from '../domain/portas/logger';
import type { AreaTemporaria, Compactador, ExtratorDeFrames } from '../domain/portas/processamento';
import type { PublicadorDeMensagens } from '../domain/portas/publicador';
import type { Relogio } from '../domain/portas/relogio';

/** Como a mensagem chegou: o caso de uso decide o que fazer na última tentativa. */
export interface ContextoDeEntrega {
  /** Quantas vezes esta mensagem já falhou antes (0 na primeira entrega). */
  tentativa: number;
  /** Se falhar agora, a mensagem vai para a fila de mortas em vez de voltar. */
  ultimaTentativa: boolean;
}

export interface Portas {
  armazenamento: Armazenamento;
  extrator: ExtratorDeFrames;
  compactador: Compactador;
  areaTemporaria: AreaTemporaria;
  publicador: PublicadorDeMensagens;
  relogio: Relogio;
  logger: Logger;
}

export interface PoliticaDeProcessamento {
  /** Maior vídeo que o worker aceita baixar (a API já limita no envio). */
  tamanhoMaximoBytes: number;
}

/** Texto do e-mail quando o erro não é do vídeo e as tentativas acabaram. */
export const MOTIVO_ERRO_INTERNO =
  'Não conseguimos processar o vídeo por um erro interno. Tente enviar de novo mais tarde.';

/**
 * Processa um `video.enviado`: baixa o vídeo do S3, extrai os frames com o
 * ffmpeg, compacta em zip, envia o zip ao S3 e publica o resultado.
 *
 * Erros e o que acontece com cada um:
 * - mensagem fora do contrato: `MensagemInvalidaError`, vai para a DLQ sem retentativa;
 * - vídeo inválido (corrompido, sem frames, grande demais): publica `video.falhou` e encerra;
 * - erro de infraestrutura (S3, broker, disco): lança, e o RabbitMQ tenta de novo;
 *   na última tentativa publica `video.falhou` para o usuário não ficar esperando.
 *
 * Idempotente: os ids publicados derivam do id recebido (UUID v5) e a chave do
 * zip é fixa por vídeo. Se o zip já existe, só republica o resultado.
 */
export class ProcessarVideoUseCase {
  constructor(
    private readonly portas: Portas,
    private readonly politica: PoliticaDeProcessamento,
  ) {}

  async execute(bruto: unknown, contexto: ContextoDeEntrega): Promise<void> {
    const mensagem = lerVideoEnviado(bruto);
    const { logger } = this.portas;
    const registro = { videoId: mensagem.videoId, mensagemId: mensagem.id, ...contexto };

    try {
      await this.processar(mensagem, registro);
    } catch (erro) {
      if (erro instanceof VideoInvalidoError) {
        logger.warn(
          { evento: 'video_invalido', ...registro, erro: erro.message },
          'vídeo não pode ser processado',
        );
        await this.publicarFalha(mensagem, erro.motivoParaUsuario);
        return;
      }
      if (contexto.ultimaTentativa) {
        logger.error(
          { evento: 'processamento_esgotado', ...registro, erro: mensagemDe(erro) },
          'tentativas esgotadas; avisando a API da falha',
        );
        await this.publicarFalha(mensagem, MOTIVO_ERRO_INTERNO);
        return;
      }
      throw erro;
    }
  }

  private async processar(mensagem: VideoEnviado, registro: object): Promise<void> {
    const { armazenamento, extrator, compactador, areaTemporaria, logger } = this.portas;
    const chaveZip = chaveDoZip(mensagem.videoId);

    // Reentrega de um vídeo que já terminou (por exemplo, o pod caiu depois de
    // enviar o zip e antes do ack): não refaz o trabalho, só avisa de novo.
    const jaProcessado = await armazenamento.totalDeFramesDoZip(chaveZip);
    if (jaProcessado !== null) {
      logger.info({ evento: 'zip_ja_existia', ...registro, chaveZip }, 'zip já existia');
      await this.publicarProcessado(mensagem, chaveZip, jaProcessado);
      return;
    }

    await this.publicar(mensagem, {
      tipo: TIPOS.PROCESSAMENTO_INICIADO,
      dados: {},
    });

    const inicio = Date.now();
    const area = await areaTemporaria.criar();
    try {
      const video = area.caminho('video');
      await armazenamento.baixar(
        mensagem.dados.chaveVideo,
        video,
        this.politica.tamanhoMaximoBytes,
      );

      const frames = area.caminho('frames');
      const totalFrames = await extrator.extrair(video, frames);
      if (totalFrames === 0)
        throw new VideoInvalidoError('O vídeo não tem nenhum frame que possa ser extraído.');

      const zip = area.caminho('frames.zip');
      await compactador.compactar(frames, zip);
      await armazenamento.enviarZip(chaveZip, zip, totalFrames);

      await this.publicarProcessado(mensagem, chaveZip, totalFrames);
      logger.info(
        { evento: 'video_processado', ...registro, totalFrames, duracaoMs: Date.now() - inicio },
        'vídeo processado',
      );
    } finally {
      await area
        .remover()
        .catch((erro: unknown) =>
          logger.warn(
            { evento: 'limpeza_falhou', ...registro, erro: mensagemDe(erro) },
            'não foi possível apagar a pasta temporária',
          ),
        );
    }
  }

  private publicarProcessado(mensagem: VideoEnviado, chaveZip: string, totalFrames: number) {
    return this.publicar(mensagem, { tipo: TIPOS.PROCESSADO, dados: { chaveZip, totalFrames } });
  }

  private publicarFalha(mensagem: VideoEnviado, motivo: string) {
    return this.publicar(mensagem, { tipo: TIPOS.FALHOU, dados: { motivo } });
  }

  private async publicar(
    origem: VideoEnviado,
    resultado: Pick<ResultadoDoWorker, 'tipo' | 'dados'>,
  ): Promise<void> {
    const mensagem = {
      id: uuidV5(`${origem.id}:${resultado.tipo}`),
      tipo: resultado.tipo,
      versao: 1,
      videoId: origem.videoId,
      origem: ORIGEM_WORKER,
      ocorridaEm: this.portas.relogio.agora().toISOString(),
      dados: resultado.dados,
    } as ResultadoDoWorker;
    await this.portas.publicador.publicar(mensagem.tipo, mensagem);
  }
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro);
}
