import { once } from 'node:events';
import { FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS, carregarEnv } from './config/env';
import { montarContainer } from './container';
import { criarLogger } from './infrastructure/observabilidade/logger';
import { criarServidorDeSaude } from './presentation/saude';

async function iniciar() {
  const env = carregarEnv();
  const logger = criarLogger(env.LOG_LEVEL);
  const { rabbit } = montarContainer(env, logger);
  // Opcional só para a transição (a API precisa passar a publicar com `userId`):
  // em produção, avisa que qualquer um com acesso ao broker pode pedir processamento.
  if (env.NODE_ENV === 'production' && env.MENSAGERIA_REMETENTE_API === undefined)
    logger.warn(
      { evento: 'remetente_nao_conferido' },
      'MENSAGERIA_REMETENTE_API não definido: o worker aceita video.enviado de qualquer remetente',
    );

  // Um tratamento além do prazo total (mais uma folga para publicar o resultado)
  // escapou do cancelamento: a sonda de vida falha e o Kubernetes reinicia o pod.
  const limiteDeTratamentoMs =
    (env.PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS + FOLGA_ATE_O_CONSUMER_TIMEOUT_SEGUNDOS) * 1000;
  const saude = criarServidorDeSaude({
    pronto: () => rabbit.conectado,
    vivo: () => rabbit.tratamentoMaisAntigoMs() <= limiteDeTratamentoMs,
  });
  saude.listen(env.PORTA_SAUDE);
  await once(saude, 'listening');

  await rabbit.conectar();
  // Sem valores do `env` no log: o CodeQL trata o objeto inteiro como sensível
  // (ele também carrega a senha do RabbitMQ na URL).
  logger.info({ evento: 'worker_iniciado' }, 'worker aguardando vídeos');

  let encerrando = false;
  const encerrar = async (sinal: string) => {
    if (encerrando) return;
    encerrando = true;
    logger.info({ evento: 'encerramento_iniciado', sinal }, 'encerrando');
    try {
      const terminou = await rabbit.pararDeConsumir(env.ENCERRAMENTO_LIMITE_MS);
      if (!terminou)
        logger.warn(
          { evento: 'encerramento_com_pendencias' },
          'vídeo em andamento não terminou a tempo; o broker vai reentregá-lo',
        );
      await rabbit.encerrar();
      saude.close();
      process.exit(0);
    } catch (erro) {
      logger.error(
        {
          evento: 'encerramento_falhou',
          erro: erro instanceof Error ? erro.message : String(erro),
        },
        'falha ao encerrar',
      );
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void encerrar('SIGTERM'));
  process.on('SIGINT', () => void encerrar('SIGINT'));

  // Erro que escapou de todo tratamento: registra no mesmo formato JSON dos outros
  // logs (o New Relic indexa por `evento`) antes de sair, em vez de um stack solto
  // no stderr. Sair é o certo: o estado do processo é desconhecido, e o que estava
  // sem ack volta para a fila e outro pod processa.
  const falhaFatal = (origem: string) => (erro: unknown) => {
    logger.error(
      {
        evento: 'falha_fatal',
        origem,
        erro: erro instanceof Error ? erro.message : String(erro),
        stack: erro instanceof Error ? erro.stack : undefined,
      },
      'erro não tratado; encerrando o processo',
    );
    process.exit(1);
  };
  process.on('uncaughtException', falhaFatal('uncaughtException'));
  process.on('unhandledRejection', falhaFatal('unhandledRejection'));
}

iniciar().catch((erro) => {
  console.error(
    JSON.stringify({
      level: 'fatal',
      service: 'fiapx-video-processor',
      evento: 'falha_ao_iniciar',
      message: erro instanceof Error ? erro.message : String(erro),
    }),
  );
  process.exit(1);
});
