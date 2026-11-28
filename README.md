# FIAP X — Video Processor

Worker do FIAP X, o sistema de processamento de vídeos do Hackathon da Fase 5 (SOAT/FIAP). Ele
recebe da [fiapx-video-api](https://github.com/Xikin/fiapx-video-api) os vídeos enviados, extrai os
frames com o ffmpeg (1 por segundo, como no projeto base), gera um `.zip` e devolve o resultado.

## Como funciona

```mermaid
sequenceDiagram
    participant API as video-api
    participant MQ as RabbitMQ
    participant W as video-processor
    participant S3
    API->>MQ: video.enviado
    MQ->>W: fila video-processor.videos
    W->>MQ: video.processamento-iniciado
    W->>S3: baixa videos/<usuario>/<video>/<arquivo>
    W->>W: ffmpeg → frame_0001.png… → frames.zip
    W->>S3: envia zips/<video>/frames.zip
    W->>MQ: video.processado (ou video.falhou)
    MQ->>API: atualiza o status / e-mail de falha
```

- **Contratos:** os mesmos schemas Zod da API, em `src/domain/mensageria/contratos.ts`.
- **Erros:** vídeo inválido vira `video.falhou` na hora; erro de infraestrutura tenta de novo e,
  na última tentativa, avisa a API ([ADR 0009](docs/adr/0009-idempotencia-e-falhas-do-worker.md)).
- **Prazos e quedas:** cada vídeo tem um prazo total abaixo do `consumer_timeout` do broker, e as
  quedas do processo (falta de memória, pod morto) contam como tentativas pela fila quorum: um
  vídeo que derruba o pod sempre é encerrado com aviso ao usuário
  ([ADR 0010](docs/adr/0010-prazo-total-e-limite-de-quedas.md)).
- **Idempotência:** chave do zip fixa e ids de mensagem determinísticos (UUID v5).
- **Segurança do ffmpeg:** binário estático, sem shell, só protocolo `file` e demuxers de vídeo,
  teto de frames, de resolução e de tempo, e nenhuma credencial no ambiente do processo
  ([ADR 0008](docs/adr/0008-extracao-de-frames-com-ffmpeg.md)).
- **Origem das mensagens:** a `chaveVideo` precisa ser do próprio `usuarioId`/`videoId`, e com
  `MENSAGERIA_REMETENTE_API` o worker só aceita `video.enviado` publicado pelo usuário da API no
  RabbitMQ (`user-id` validado pelo broker). Para isso a API precisa publicar com `userId`.
- **Escala:** um vídeo por pod (`WORKER_CONCORRENCIA=1`), pods escalados pelo KEDA conforme a fila
  ([ADR 0004 da API](https://github.com/Xikin/fiapx-video-api/blob/main/docs/adr/0004-escala-do-worker-pela-fila.md)).

## Estrutura (Clean Architecture)

```
src/
  domain/          contratos das mensagens, erros e portas (interfaces)
  application/     ProcessarVideoUseCase
  infrastructure/  RabbitMQ, S3, ffmpeg, zip, pasta temporária, logger
  presentation/    sondas de saúde HTTP (/health e /health/ready)
  container.ts     composition root
  main.ts          inicialização e encerramento gracioso
```

## Rodar localmente

Requisitos: Docker e Node.js 22.

O jeito mais simples é subir o sistema inteiro pelo `docker-compose.yml` da fiapx-video-api, com
os dois repositórios lado a lado. Para rodar só o worker:

```bash
docker compose up -d --build   # RabbitMQ, LocalStack (S3) e o worker
```

Ou fora do Docker, contra os serviços do compose:

```bash
cp .env.example .env
npm ci
npm run dev
```

## Configuração

| Variável                               | Padrão      | Para quê                                         |
| -------------------------------------- | ----------- | ------------------------------------------------ |
| `RABBITMQ_URL`                         | obrigatória | Broker; em produção exige `amqps://`             |
| `S3_BUCKET`                            | obrigatória | Bucket dos vídeos e dos zips                     |
| `S3_ENDPOINT` / `S3_FORCE_PATH_STYLE`  | —           | LocalStack local; `https://` em produção         |
| `S3_CONTA_DONA`                        | —           | Conta AWS dona do bucket (12 dígitos)            |
| `PERMITIR_CONEXAO_SEM_TLS`             | `false`     | Libera amqp/http em produção (só local)          |
| `FRAMES_POR_SEGUNDO`                   | `1`         | Frames extraídos por segundo de vídeo            |
| `FRAMES_MAXIMO`                        | `3600`      | Teto de frames por vídeo                         |
| `FFMPEG_THREADS`                       | —           | Threads do ffmpeg; use o limite de CPU do pod    |
| `PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS`  | `900`       | Tempo máximo do ffmpeg                           |
| `PROCESSAMENTO_PRAZO_TOTAL_SEGUNDOS`   | `1500`      | Prazo do vídeo inteiro (download, ffmpeg, envio) |
| `MENSAGERIA_CONSUMER_TIMEOUT_SEGUNDOS` | `1800`      | O `consumer_timeout` do RabbitMQ (só informa)    |
| `VIDEO_TAMANHO_MAXIMO_MB`              | `500`       | Maior vídeo aceito                               |
| `VIDEO_PIXELS_MAXIMO`                  | `8294400`   | Maior resolução aceita (padrão: 4K)              |
| `WORKER_CONCORRENCIA`                  | `1`         | Vídeos ao mesmo tempo por pod                    |
| `MENSAGERIA_MAX_TENTATIVAS`            | `3`         | Tentativas (quedas incluídas) antes da DLQ       |
| `MENSAGERIA_ATRASO_RETENTATIVA_MS`     | `10000`     | Espera entre tentativas                          |
| `MENSAGERIA_REMETENTE_API`             | —           | Único `user-id` aceito em `video.enviado`        |
| `ENCERRAMENTO_LIMITE_MS`               | `25000`     | Quanto o SIGTERM espera o vídeo em andamento     |
| `PORTA_SAUDE`                          | `3001`      | Porta de `/health` e `/health/ready`             |

As sondas: `/health/ready` responde 503 sem conexão com o broker; `/health` responde 503 quando um
vídeo passa do prazo total sem terminar (algo preso que ignorou o cancelamento), e o Kubernetes
reinicia o pod.

### Espaço em disco

O pico de espaço de um vídeo é o próprio vídeo mais os frames PNG. O zip não passa pelo disco: vai
direto para o S3 enquanto é gerado. Em 1080p cada PNG tem de 2 a 4 MB, então com
`FRAMES_MAXIMO=3600` um vídeo pode chegar a cerca de 11 GB de frames. Dimensione o `emptyDir` do pod
(`sizeLimit`) para pelo menos:

```
WORKER_CONCORRENCIA × (VIDEO_TAMANHO_MAXIMO_MB + FRAMES_MAXIMO × 3 MB)
```

O `tmpfs` de 2 GB do Compose serve para vídeos curtos de teste. Se o disco encher, o worker trata
como problema do ambiente e tenta de novo; o vídeo não é dado como corrompido.

### Migração das filas

Versões anteriores criavam a fila principal como clássica e a de retentativa com TTL na própria
fila. O worker atual usa as filas existentes como estão e registra `fila_com_argumentos_antigos` no
log, então o deploy não quebra. Para ganhar o limite de quedas (fila quorum):

1. Escale o worker para zero e espere `video-processor.videos` esvaziar.
2. Apague a fila (`rabbitmqadmin delete queue name=video-processor.videos`). Faça isso numa janela
   sem envios: sem fila ligada, o exchange descarta o que a API publicar nesse intervalo.
3. Suba o worker, que recria a fila como quorum.

A fila `video-processor.videos.retry` antiga pode ficar: com o atraso agora em cada mensagem, vale o
menor entre os dois. Para tirar o TTL antigo, apague-a quando estiver vazia.

### Permissões na AWS

[`infra/aws/politica-iam-worker.json`](infra/aws/politica-iam-worker.json) é a política mínima do
worker (troque `NOME_DO_BUCKET`): leitura em `videos/*`, escrita e leitura em `zips/*`, e
`s3:ListBucket` no bucket. A listagem é necessária: sem ela, consultar um objeto que não existe
responde 403 em vez de 404, e o worker trataria "o zip ainda não existe" como falha do S3. Ela não
pode ser restrita por `s3:prefix`: essa condição só existe em requisições de listagem, e a consulta
de um objeto voltaria a receber 403. O custo é o worker poder listar os nomes das chaves do bucket,
não o conteúdo.

## Testes e qualidade

```bash
npm test          # unitários + integração (RabbitMQ e LocalStack com Testcontainers, ffmpeg real)
npm run lint
npm run typecheck
```

Os testes de integração precisam de Docker e do `ffmpeg` no PATH (ou em `FFMPEG_PATH`). A
cobertura mínima é 80%. O CI roda formatação, lint, tipos, testes, `npm audit`, gitleaks,
hadolint, Trivy, CodeQL e SonarQube Cloud, como na API.
