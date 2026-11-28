# ADRs — Architecture Decision Records

As decisões que valem para todo o FIAP X (microsserviços, upload direto no S3, RabbitMQ com
outbox e DLQ, escala do worker pelo KEDA, autenticação, ambiente local e esteira) ficam na
[fiapx-video-api](https://github.com/Xikin/fiapx-video-api/tree/main/docs/adr). Aqui ficam as
decisões próprias do worker, na mesma numeração.

| ADR                                             | Decisão                                                      | Status |
| ----------------------------------------------- | ------------------------------------------------------------ | ------ |
| [0008](0008-extracao-de-frames-com-ffmpeg.md)   | Extração com ffmpeg estático e entrada restrita              | Aceita |
| [0009](0009-idempotencia-e-falhas-do-worker.md) | Worker sem banco, idempotente e que sempre avisa o resultado | Aceita |
| [0010](0010-prazo-total-e-limite-de-quedas.md)  | Prazo total por vídeo e limite de quedas pela fila quorum    | Aceita |
