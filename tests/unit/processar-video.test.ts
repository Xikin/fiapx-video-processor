import { describe, expect, it } from 'vitest';
import {
  MOTIVO_ERRO_INTERNO,
  ProcessarVideoUseCase,
  type ContextoDeEntrega,
} from '../../src/application/processar-video.use-case';
import { PrazoEsgotadoError, VideoInvalidoError } from '../../src/domain/erros';
import {
  MensagemInvalidaError,
  TIPOS,
  chaveDoZip,
  processamentoIniciadoSchema,
  videoFalhouSchema,
  videoProcessadoSchema,
} from '../../src/domain/mensageria/contratos';
import {
  AGORA,
  ArmazenamentoEmMemoria,
  AreaTemporariaFalsa,
  CompactadorFalso,
  ExtratorFalso,
  LoggerEspiao,
  PublicadorEmMemoria,
  relogioFixo,
} from '../support/fakes';
import { VIDEO_ID, videoEnviado } from '../support/mensagens';

const PRIMEIRA: ContextoDeEntrega = {
  tentativa: 0,
  ultimaTentativa: false,
  tentativasEsgotadas: false,
};
const ULTIMA: ContextoDeEntrega = {
  tentativa: 2,
  ultimaTentativa: true,
  tentativasEsgotadas: false,
};
/** O processo caiu em todas as tentativas e o broker entregou de novo. */
const ESGOTADA: ContextoDeEntrega = {
  tentativa: 3,
  ultimaTentativa: true,
  tentativasEsgotadas: true,
};
const LIMITE = 10 * 1024 * 1024;

function montar(prazoTotalMs = 60_000) {
  const portas = {
    armazenamento: new ArmazenamentoEmMemoria(),
    extrator: new ExtratorFalso(3),
    compactador: new CompactadorFalso(),
    areaTemporaria: new AreaTemporariaFalsa(),
    publicador: new PublicadorEmMemoria(),
    relogio: relogioFixo(),
    logger: new LoggerEspiao(),
  };
  const caso = new ProcessarVideoUseCase(portas, { tamanhoMaximoBytes: LIMITE, prazoTotalMs });
  return { caso, ...portas };
}

describe('ProcessarVideoUseCase', () => {
  it('baixa, extrai, compacta, envia o zip e publica iniciado e processado', async () => {
    const { caso, armazenamento, compactador, areaTemporaria, publicador } = montar();

    await caso.execute(videoEnviado(), PRIMEIRA);

    expect(armazenamento.baixados).toEqual([
      {
        chave: `videos/usuario-1/${VIDEO_ID}/ferias.mp4`,
        destino: '/tmp/area-1/video',
        limiteBytes: LIMITE,
      },
    ]);
    expect(compactador.chamadas.map((c) => c.pasta)).toEqual(['/tmp/area-1/frames']);
    // O zip vai do compactador direto para o armazenamento, sem arquivo no meio.
    expect(armazenamento.objetos.get(chaveDoZip(VIDEO_ID))).toEqual({
      conteudo: 'zip-de:/tmp/area-1/frames',
      totalFrames: 3,
    });
    expect(publicador.tipos()).toEqual([TIPOS.PROCESSAMENTO_INICIADO, TIPOS.PROCESSADO]);
    expect(areaTemporaria.removidas).toBe(1);

    const [iniciado, processado] = publicador.publicadas.map((p) => p.mensagem);
    expect(processamentoIniciadoSchema.parse(iniciado).origem).toBe('fiapx-video-processor');
    expect(videoProcessadoSchema.parse(processado)).toMatchObject({
      videoId: VIDEO_ID,
      ocorridaEm: AGORA.toISOString(),
      dados: { chaveZip: `zips/${VIDEO_ID}/frames.zip`, totalFrames: 3 },
    });
  });

  it('gera os mesmos ids se a mesma mensagem for processada de novo (idempotência na API)', async () => {
    const a = montar();
    const b = montar();
    await a.caso.execute(videoEnviado(), PRIMEIRA);
    await b.caso.execute(videoEnviado(), { ...PRIMEIRA, tentativa: 1 });

    const ids = (m: ReturnType<typeof montar>) => m.publicador.publicadas.map((p) => p.mensagem.id);
    expect(ids(a)).toEqual(ids(b));
    expect(new Set(ids(a)).size).toBe(2); // um id por tipo de resultado
  });

  it('zip já existente: não refaz o trabalho, só republica o resultado', async () => {
    const { caso, armazenamento, extrator, publicador, logger } = montar();
    armazenamento.objetos.set(chaveDoZip(VIDEO_ID), { totalFrames: 42 });

    await caso.execute(videoEnviado(), PRIMEIRA);

    expect(extrator.chamadas).toBe(0);
    expect(armazenamento.baixados).toEqual([]);
    expect(publicador.tipos()).toEqual([TIPOS.PROCESSADO]);
    expect(publicador.publicadas[0]!.mensagem).toMatchObject({ dados: { totalFrames: 42 } });
    expect(logger.eventos('info')).toContain('zip_ja_existia');
  });

  it('vídeo inválido: publica video.falhou com o motivo para o usuário, sem retentativa', async () => {
    const { caso, extrator, publicador, areaTemporaria, armazenamento } = montar();
    extrator.resultado = new VideoInvalidoError('Arquivo corrompido.', 'moov atom not found');

    await expect(caso.execute(videoEnviado(), PRIMEIRA)).resolves.toBeUndefined();

    expect(publicador.tipos()).toEqual([TIPOS.PROCESSAMENTO_INICIADO, TIPOS.FALHOU]);
    const falhou = videoFalhouSchema.parse(publicador.publicadas[1]!.mensagem);
    expect(falhou.dados.motivo).toBe('Arquivo corrompido.'); // sem o detalhe técnico
    expect(areaTemporaria.removidas).toBe(1);
    expect(armazenamento.objetos.size).toBe(0);
  });

  it('nenhum frame extraído conta como vídeo inválido', async () => {
    const { caso, extrator, publicador, compactador } = montar();
    extrator.resultado = 0;

    await caso.execute(videoEnviado(), PRIMEIRA);

    expect(compactador.chamadas).toEqual([]);
    expect(publicador.tipos().at(-1)).toBe(TIPOS.FALHOU);
  });

  it('erro de infraestrutura antes da última tentativa: lança para o RabbitMQ tentar de novo', async () => {
    const { caso, armazenamento, publicador, areaTemporaria } = montar();
    armazenamento.falharAoEnviar = new Error('S3 fora do ar');

    await expect(caso.execute(videoEnviado(), PRIMEIRA)).rejects.toThrow('S3 fora do ar');

    expect(publicador.tipos()).toEqual([TIPOS.PROCESSAMENTO_INICIADO]);
    expect(areaTemporaria.removidas).toBe(1); // limpa mesmo falhando
  });

  it('erro de infraestrutura na última tentativa: avisa a API com motivo genérico', async () => {
    const { caso, armazenamento, publicador, logger } = montar();
    armazenamento.falharAoBaixar = new Error('ECONNRESET');

    await expect(caso.execute(videoEnviado(), ULTIMA)).resolves.toBeUndefined();

    const falhou = videoFalhouSchema.parse(publicador.publicadas.at(-1)!.mensagem);
    expect(falhou.dados.motivo).toBe(MOTIVO_ERRO_INTERNO);
    expect(logger.eventos('error')).toEqual(['processamento_esgotado']);
  });

  it('se nem o aviso de falha sai, o erro sobe (a mensagem vai para a DLQ)', async () => {
    const { caso, extrator, publicador } = montar();
    extrator.resultado = new VideoInvalidoError('Arquivo corrompido.');
    let chamadas = 0;
    const original = publicador.publicar.bind(publicador);
    publicador.publicar = async (rk, m) => {
      if (++chamadas === 2) throw new Error('broker fora');
      return original(rk, m);
    };

    await expect(caso.execute(videoEnviado(), PRIMEIRA)).rejects.toThrow('broker fora');
  });

  it('mensagem fora do contrato lança MensagemInvalidaError antes de tocar em qualquer coisa', async () => {
    const { caso, armazenamento, publicador, areaTemporaria } = montar();

    await expect(caso.execute({ tipo: 'video.enviado' }, PRIMEIRA)).rejects.toBeInstanceOf(
      MensagemInvalidaError,
    );
    expect(areaTemporaria.criadas).toBe(0);
    expect(armazenamento.baixados).toEqual([]);
    expect(publicador.publicadas).toEqual([]);
  });

  it('prazo total esgotado: interrompe a etapa em curso e lança PrazoEsgotadoError', async () => {
    const { caso, extrator, publicador, areaTemporaria } = montar(20);
    extrator.resultado = 'esperar o sinal'; // um ffmpeg (ou download) que não termina

    await expect(caso.execute(videoEnviado(), PRIMEIRA)).rejects.toBeInstanceOf(PrazoEsgotadoError);
    expect(publicador.tipos()).toEqual([TIPOS.PROCESSAMENTO_INICIADO]); // vai para retentativa
    expect(areaTemporaria.removidas).toBe(1);
  });

  it('prazo esgotado na última tentativa: avisa a falha em vez de lançar', async () => {
    const { caso, extrator, publicador } = montar(20);
    extrator.resultado = 'esperar o sinal';

    await caso.execute(videoEnviado(), ULTIMA);
    expect(publicador.tipos().at(-1)).toBe(TIPOS.FALHOU);
  });

  it('no fim, o sinal é disparado para liberar o que ficou aberto (zip não lido)', async () => {
    const { caso, compactador } = montar();
    await caso.execute(videoEnviado(), PRIMEIRA);
    expect(compactador.chamadas[0]!.sinal?.aborted).toBe(true);
  });

  it('última tentativa com o zip já enviado: publica processado, não falha', async () => {
    const { caso, publicador, logger } = montar();
    // O zip sobe, mas a primeira publicação de `processado` falha (broker instável).
    const original = publicador.publicar.bind(publicador);
    let falhou = false;
    publicador.publicar = async (rk, m) => {
      if (rk === TIPOS.PROCESSADO && !falhou) {
        falhou = true;
        throw new Error('broker instável');
      }
      return original(rk, m);
    };

    await caso.execute(videoEnviado(), ULTIMA);

    expect(publicador.tipos()).toEqual([TIPOS.PROCESSAMENTO_INICIADO, TIPOS.PROCESSADO]);
    expect(logger.eventos('error')).toEqual(['processamento_esgotado']);
  });

  it('última tentativa sem conseguir consultar o S3: publica a falha e registra o motivo', async () => {
    const { caso, armazenamento, publicador, logger } = montar();
    // S3 fora do ar: a consulta inicial falha (erro de infraestrutura) e a do desfecho também.
    armazenamento.falharAoConsultar = new Error('S3 fora do ar');

    await expect(caso.execute(videoEnviado(), ULTIMA)).resolves.toBeUndefined();

    expect(publicador.tipos()).toEqual([TIPOS.FALHOU]);
    expect(logger.eventos('warn')).toContain('zip_nao_conferido');
  });

  describe('tentativas esgotadas por queda do processo', () => {
    it('não processa de novo e avisa a falha', async () => {
      const { caso, armazenamento, extrator, areaTemporaria, publicador, logger } = montar();

      await caso.execute(videoEnviado(), ESGOTADA);

      expect(extrator.chamadas).toBe(0);
      expect(armazenamento.baixados).toEqual([]);
      expect(areaTemporaria.criadas).toBe(0);
      expect(publicador.tipos()).toEqual([TIPOS.FALHOU]);
      const falhou = videoFalhouSchema.parse(publicador.publicadas[0]!.mensagem);
      expect(falhou.dados.motivo).toBe(MOTIVO_ERRO_INTERNO);
      expect(logger.eventos('error')).toEqual(['tentativas_esgotadas_por_queda']);
    });

    it('se o zip chegou ao S3 antes da queda, avisa que está pronto', async () => {
      const { caso, armazenamento, extrator, publicador } = montar();
      armazenamento.objetos.set(chaveDoZip(VIDEO_ID), { totalFrames: 9 });

      await caso.execute(videoEnviado(), ESGOTADA);

      expect(extrator.chamadas).toBe(0);
      expect(publicador.tipos()).toEqual([TIPOS.PROCESSADO]);
      expect(publicador.publicadas[0]!.mensagem).toMatchObject({ dados: { totalFrames: 9 } });
    });
  });

  it('falha ao apagar a pasta temporária só gera aviso', async () => {
    const { caso, areaTemporaria, publicador, logger } = montar();
    areaTemporaria.falharAoRemover = true;

    await caso.execute(videoEnviado(), PRIMEIRA);

    expect(publicador.tipos().at(-1)).toBe(TIPOS.PROCESSADO);
    expect(logger.eventos('warn')).toEqual(['limpeza_falhou']);
  });
});
