# ADR-0010: Prazo total por vídeo e limite de quedas pela fila quorum

**Status:** Aceita

## Contexto

O ADR 0009 garante que o usuário sempre recebe um resultado, mas só conta as falhas que o próprio
worker vê: o tratamento lança, o worker reencaminha com `x-tentativas + 1`. Dois casos escapavam:

- **O processo cai no meio do vídeo** (falta de memória, pod morto). O worker nunca vê o erro, a
  mensagem volta para a fila com o mesmo `x-tentativas`, o próximo pod pega e cai também, sem fim.
  O vídeo fica em `PROCESSANDO` para sempre e consome pods em sequência.
- **Um vídeo trava sem falhar.** Só o ffmpeg tinha tempo limite; um download ou envio parado no S3
  segurava o worker indefinidamente. Passados 30 minutos, o `consumer_timeout` do RabbitMQ fecha o
  canal de consumo e devolve à fila todas as mensagens em andamento nele, e o worker deixava de
  consumir sem deixar de se declarar pronto.

## Decisão

- **Fila principal quorum**, com `x-delivery-limit`. Ela conta as reentregas sem ack no cabeçalho
  `x-delivery-count`, e o worker soma isso a `x-tentativas`. Quando a soma atinge
  `MENSAGERIA_MAX_TENTATIVAS`, a entrega chega com `tentativasEsgotadas`: o caso de uso **não
  processa de novo** (repetiria a queda) e só publica o desfecho. O `x-delivery-limit` fica um pouco
  acima, como rede de segurança caso até esse encerramento derrube o processo.
- **Desfecho final confere o zip.** Na última tentativa, ou com as tentativas esgotadas, o worker
  verifica se o zip já está no S3: se estiver, publica `video.processado`, e não `video.falhou`.
- **Prazo total por vídeo** (`PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS`), propagado como `AbortSignal` a
  todas as etapas. A configuração exige: tempo do ffmpeg < prazo total < `consumer_timeout` − folga.
  O cliente S3 também tem limite de inatividade de socket.
- **Canais reabertos.** Se o broker fechar só um canal (publicação recusada, `consumer_timeout`), o
  worker o reabre; a queda da conexão inteira continua com a recuperação da amqplib.
- **Sonda de vida.** `/health` responde 503 se um tratamento passar do prazo total mais a folga,
  sinal de algo preso que ignorou o cancelamento.
- **Atraso da retentativa por mensagem** (`expiration`), e não por fila (`x-message-ttl`): mudar o
  atraso não exige recriar a fila.

## Consequências

- Um vídeo que derruba o pod é encerrado depois de `MENSAGERIA_MAX_TENTATIVAS` quedas, com e-mail
  de erro ao usuário, em vez de circular para sempre.
- Encerramentos de pod no meio de um vídeo (deploys) também gastam tentativas. Com o encerramento
  gracioso (ADR 0009) isso só acontece com vídeos mais longos que `ENCERRAMENTO_LIMITE_MS`.
- Filas criadas antes desta decisão continuam funcionando sem a contagem de quedas; a migração
  (apagar e recriar a fila principal) está no README.
- `MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS` precisa acompanhar o valor configurado no broker: o worker
  não consegue lê-lo, só confiar no que foi informado.
