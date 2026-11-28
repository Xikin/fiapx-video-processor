# ADR-0009: Worker sem banco, idempotente e que sempre avisa o resultado

**Status:** Aceita

## Contexto

O RabbitMQ entrega "pelo menos uma vez" (ADR 0003): um pod pode cair depois de enviar o zip e
antes do ack, e o mesmo `video.enviado` chega de novo. Além disso, se as tentativas acabarem por um
erro de infraestrutura, a mensagem vai para a DLQ e, sem aviso, o vídeo ficaria preso em
`PROCESSANDO` para o usuário.

## Decisão

- **Sem banco no worker.** O estado de cada vídeo fica na API; o worker só transforma.
- **Zip em chave fixa:** `zips/<videoId>/frames.zip`, com o total de frames no metadado
  `x-amz-meta-total-frames`. Se o zip já existe, o worker não refaz o trabalho, só republica o
  resultado.
- **Ids determinísticos:** cada resultado publicado usa um UUID v5 de `<id recebido>:<tipo>`. Uma
  reentrega gera os mesmos ids, e a tabela `mensagens_processadas` da API descarta a duplicata.
- **Três tipos de erro:**
  - mensagem fora do contrato → DLQ direto, sem retentativa;
  - vídeo inválido → `video.falhou` na hora, com motivo para o usuário;
  - infraestrutura (S3, broker, disco) → retentativa com atraso; **na última tentativa** o worker
    publica `video.falhou` com um motivo genérico antes de desistir.
- **Encerramento gracioso:** no `SIGTERM` o worker para de receber, espera o vídeo atual
  (`ENCERRAMENTO_LIMITE_MS`) e fecha os canais para o broker confirmar o ack. O que não terminar
  volta para a fila e outro pod processa.

## Consequências

- Processar duas vezes é seguro e barato.
- O usuário sempre recebe um resultado, mesmo quando o problema não é do vídeo.
- O `terminationGracePeriodSeconds` do pod precisa ser maior que `ENCERRAMENTO_LIMITE_MS`.
