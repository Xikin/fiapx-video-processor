import {
  ORIGEM_WORKER,
  TIPOS,
  chaveDoZip,
  lerVideoEnviado,
  type ResultadoDoWorker,
  type VideoEnviado,
} from '../domain/mensageria/contratos';
import { uuidV5 } from '../domain/mensageria/ids';
import { PrazoEsgotadoError, VideoInvalidoError } from '../domain/erros';
import type { Armazenamento } from '../domain/portas/armazenamento';
import type { ContextoDeEntrega } from '../domain/portas/consumo';
import type { Logger } from '../domain/portas/logger';
import type { AreaTemporaria, Compactador, ExtratorDeFrames } from '../domain/portas/processamento';
import type { PublicadorDeMensagens } from '../domain/portas/publicador';
import type { Relogio } from '../domain/portas/relogio';

/** A definição mora no domínio (`portas/consumo`); reexportada para quem já importava daqui. */
export type { ContextoDeEntrega } from '../domain/portas/consumo';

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
  /**
   * Prazo de download + extração + envio do zip. Precisa ficar abaixo do
   * `consumer_timeout` do RabbitMQ: passado dele, o broker fecha o canal e
   * devolve à fila todas as mensagens em andamento, não só a lenta.
   */
  prazoTotalMs: number;
}

/** Texto do e-mail quando o erro não é do vídeo e as tentativas acabaram. */
export const MOTIVO_ERRO_INTERNO =
  'Não conseguimos processar o vídeo por um erro interno. Tente enviar de novo mais tarde.';

/**
 * `tipo` e `dados` de um resultado, com cada `tipo` preso aos seus `dados`.
 * O condicional distribui sobre a união; um `Pick` direto da união misturaria
 * os campos e aceitaria, por exemplo, `video.falhou` com `dados.chaveZip`.
 */
type CorpoDoResultado<T = ResultadoDoWorker> = T extends ResultadoDoWorker
  ? Pick<T, 'tipo' | 'dados'>
  : never;

/**
 * Processa um `video.enviado`: baixa o vídeo do S3, extrai os frames com o
 * ffmpeg, compacta em zip, envia o zip ao S3 e publica o resultado.
 *
 * Erros e o que acontece com cada um:
 * - mensagem fora do contrato: `MensagemInvalidaError`, vai para a DLQ sem retentativa;
 * - vídeo inválido (corrompido, sem frames, grande demais): publica `video.falhou` e encerra;
 * - erro de infraestrutura (S3, broker, disco, prazo): lança, e o RabbitMQ tenta de novo;
 *   na última tentativa publica o desfecho para o usuário não ficar esperando;
 * - o processo caiu em todas as tentativas: não processa de novo, só publica o desfecho.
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

    // O processo caiu em todas as tentativas (provavelmente o próprio vídeo esgota a
    // memória do pod): processar de novo repetiria a queda para sempre. Só encerra o caso.
    if (contexto.tentativasEsgotadas) {
      logger.error(
        { evento: 'tentativas_esgotadas_por_queda', ...registro },
        'o processo caiu em todas as tentativas; encerrando sem processar de novo',
      );
      await this.avisarDesfechoFinal(mensagem, registro);
      return;
    }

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
          'tentativas esgotadas; avisando a API do desfecho',
        );
        await this.avisarDesfechoFinal(mensagem, registro);
        return;
      }
      throw erro;
    }
  }

  private async processar(mensagem: VideoEnviado, registro: object): Promise<void> {
    const { armazenamento, extrator, compactador, areaTemporaria, logger, relogio } = this.portas;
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

    const inicio = relogio.agora().getTime();
    // Um único sinal para todas as etapas: o prazo o dispara no meio do caminho, e o
    // `finally` o dispara no fim para liberar o que ainda estiver aberto (o zip que
    // ninguém terminou de ler, um ffmpeg ainda vivo).
    const controle = new AbortController();
    const prazoMs = this.politica.prazoTotalMs;
    const relogioDoPrazo = setTimeout(
      () => controle.abort(new PrazoEsgotadoError(prazoMs)),
      prazoMs,
    );
    const area = await areaTemporaria.criar();
    try {
      const video = area.caminho('video');
      await armazenamento.baixar(
        mensagem.dados.chaveVideo,
        video,
        this.politica.tamanhoMaximoBytes,
        controle.signal,
      );

      const frames = area.caminho('frames');
      const totalFrames = await extrator.extrair(video, frames, controle.signal);
      if (totalFrames === 0)
        throw new VideoInvalidoError('O vídeo não tem nenhum frame que possa ser extraído.');

      // O zip vai direto para o S3 conforme é gerado: não ocupa disco (metade do
      // pico de espaço) e a compactação acontece junto com o envio, não antes.
      const zip = await compactador.compactar(frames, controle.signal);
      await armazenamento.enviarZip(chaveZip, zip, totalFrames, controle.signal);

      await this.publicarProcessado(mensagem, chaveZip, totalFrames);
      logger.info(
        {
          evento: 'video_processado',
          ...registro,
          totalFrames,
          duracaoMs: relogio.agora().getTime() - inicio,
        },
        'vídeo processado',
      );
    } catch (erro) {
      // Interrompidos pelo prazo, os adaptadores lançam cada um o seu erro de
      // cancelamento; a causa que interessa ao log e à retentativa é o prazo.
      if (controle.signal.reason instanceof PrazoEsgotadoError) throw controle.signal.reason;
      throw erro;
    } finally {
      clearTimeout(relogioDoPrazo);
      controle.abort(); // sem efeito se já terminou tudo; senão, libera os recursos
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

  /**
   * Sem mais tentativas, decide o que dizer à API. Se o zip já está no S3 (o envio
   * terminou e só a publicação falhou), o vídeo está pronto: avisar falha mandaria
   * ao usuário um e-mail de erro com os frames prontos no bucket.
   */
  private async avisarDesfechoFinal(mensagem: VideoEnviado, registro: object): Promise<void> {
    const chaveZip = chaveDoZip(mensagem.videoId);
    const totalFrames = await this.totalDeFramesSemFalhar(chaveZip, registro);
    if (totalFrames !== null) await this.publicarProcessado(mensagem, chaveZip, totalFrames);
    else await this.publicarFalha(mensagem, MOTIVO_ERRO_INTERNO);
  }

  /** Consulta o zip sem lançar: com o S3 fora do ar, não há como saber, e vale a falha. */
  private async totalDeFramesSemFalhar(chaveZip: string, registro: object) {
    try {
      return await this.portas.armazenamento.totalDeFramesDoZip(chaveZip);
    } catch (erro) {
      this.portas.logger.warn(
        { evento: 'zip_nao_conferido', ...registro, erro: mensagemDe(erro) },
        'não foi possível conferir se o zip existe; o desfecho será falha',
      );
      return null;
    }
  }

  private publicarProcessado(mensagem: VideoEnviado, chaveZip: string, totalFrames: number) {
    return this.publicar(mensagem, { tipo: TIPOS.PROCESSADO, dados: { chaveZip, totalFrames } });
  }

  private publicarFalha(mensagem: VideoEnviado, motivo: string) {
    return this.publicar(mensagem, { tipo: TIPOS.FALHOU, dados: { motivo } });
  }

  private async publicar(origem: VideoEnviado, resultado: CorpoDoResultado): Promise<void> {
    // Sem `as`: espalhar uma união preserva o par tipo ↔ dados, e o compilador
    // recusa um resultado fora do contrato.
    const mensagem: ResultadoDoWorker = {
      id: uuidV5(`${origem.id}:${resultado.tipo}`),
      versao: 1,
      videoId: origem.videoId,
      origem: ORIGEM_WORKER,
      ocorridaEm: this.portas.relogio.agora().toISOString(),
      ...resultado,
    };
    await this.portas.publicador.publicar(mensagem.tipo, mensagem);
  }
}

function mensagemDe(erro: unknown): string {
  return erro instanceof Error ? erro.message : String(erro);
}
