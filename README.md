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
- **Idempotência:** chave do zip fixa e ids de mensagem determinísticos (UUID v5).
- **Segurança do ffmpeg:** binário estático, sem shell, só protocolo `file` e demuxers de vídeo,
  teto de frames e tempo limite ([ADR 0008](docs/adr/0008-extracao-de-frames-com-ffmpeg.md)).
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

| Variável                              | Padrão      | Para quê                                     |
| ------------------------------------- | ----------- | -------------------------------------------- |
| `RABBITMQ_URL`                        | obrigatória | Conexão com o broker                         |
| `S3_BUCKET`                           | obrigatória | Bucket dos vídeos e dos zips                 |
| `S3_ENDPOINT` / `S3_FORCE_PATH_STYLE` | —           | LocalStack no ambiente local                 |
| `FRAMES_POR_SEGUNDO`                  | `1`         | Frames extraídos por segundo de vídeo        |
| `FRAMES_MAXIMO`                       | `3600`      | Teto de frames por vídeo                     |
| `PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS` | `900`       | Tempo máximo do ffmpeg                       |
| `VIDEO_TAMANHO_MAXIMO_MB`             | `500`       | Maior vídeo aceito                           |
| `WORKER_CONCORRENCIA`                 | `1`         | Vídeos ao mesmo tempo por pod                |
| `MENSAGERIA_MAX_TENTATIVAS`           | `3`         | Tentativas antes da DLQ                      |
| `MENSAGERIA_ATRASO_RETENTATIVA_MS`    | `10000`     | Espera entre tentativas                      |
| `ENCERRAMENTO_LIMITE_MS`              | `25000`     | Quanto o SIGTERM espera o vídeo em andamento |
| `PORTA_SAUDE`                         | `3001`      | Porta de `/health` e `/health/ready`         |

## Testes e qualidade

```bash
npm test          # unitários + integração (RabbitMQ e LocalStack com Testcontainers, ffmpeg real)
npm run lint
npm run typecheck
```

Os testes de integração precisam de Docker e do `ffmpeg` no PATH (ou em `FFMPEG_PATH`). A
cobertura mínima é 80%. O CI roda formatação, lint, tipos, testes, `npm audit`, gitleaks,
hadolint, Trivy, CodeQL e SonarQube Cloud, como na API.
