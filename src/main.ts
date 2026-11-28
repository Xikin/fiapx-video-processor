import { once } from 'node:events';
import { carregarEnv } from './config/env';
import { montarContainer } from './container';
import { criarLogger } from './infrastructure/observabilidade/logger';
import { criarServidorDeSaude } from './presentation/saude';

async function iniciar() {
  const env = carregarEnv();
  const logger = criarLogger(env.LOG_LEVEL);
  const { rabbit } = montarContainer(env, logger);

  const saude = criarServidorDeSaude({ pronto: () => rabbit.conectado });
  saude.listen(env.PORTA_SAUDE);
  await once(saude, 'listening');

  await rabbit.conectar();
  logger.info(
    { evento: 'worker_iniciado', concorrencia: env.WORKER_CONCORRENCIA },
    'worker aguardando vídeos',
  );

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
