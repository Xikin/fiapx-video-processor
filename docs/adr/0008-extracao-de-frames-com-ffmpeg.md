# ADR-0008: Extração de frames com ffmpeg estático e entrada restrita

**Status:** Aceita

## Contexto

O projeto base extrai os frames com `ffmpeg -i video -vf fps=1 frame_%04d.png` e compacta tudo
num zip. O ffmpeg lê arquivos enviados por qualquer usuário, então ele é a parte mais exposta do
worker: um arquivo malicioso pode explorar um demuxer, fazer o ffmpeg abrir outros arquivos
(playlist HLS, `concat`) ou simplesmente rodar para sempre.

## Decisão

- Manter a regra do projeto base: 1 frame por segundo (`FRAMES_POR_SEGUNDO`), PNG, nomes
  `frame_0001.png`…, todos num `.zip`.
- Usar o **binário estático** do ffmpeg (`mwader/static-ffmpeg`, fixado por digest) copiado para a
  imagem: mesma versão em qualquer ambiente, sem pacotes do Alpine.
- Chamar o ffmpeg com `spawn` e argumentos em lista, sem shell. O arquivo é salvo com um nome fixo
  (`video`), nunca com o nome enviado pelo usuário.
- Restringir a entrada: `-protocol_whitelist file` e `-format_whitelist` só com os contêineres que
  a API aceita (mp4, mov, avi, mkv, webm).
- Limitar o trabalho: teto de frames (`FRAMES_MAXIMO`), tempo limite (`PROCESSAMENTO_TEMPO_LIMITE_SEGUNDOS`,
  com `SIGKILL`) e tamanho máximo do download, conferido durante o streaming.
- PNG já é comprimido: os frames entram no zip sem compressão (`yazl`, em streaming).
- O contêiner roda como usuário sem privilégio (uid 10001), com sistema de arquivos somente
  leitura e `/tmp` em `tmpfs`/`emptyDir`. Cada vídeo usa uma pasta própria, apagada no fim.

## Consequências

- Erro do ffmpeg, tempo esgotado ou vídeo sem frames viram `VideoInvalidoError`: o usuário recebe
  `video.falhou` com um motivo legível e o vídeo não volta para a fila.
- Atualizar o ffmpeg é trocar o digest no `Dockerfile` (o Dependabot acompanha a imagem).
- Os testes de integração rodam o ffmpeg de verdade, inclusive com uma playlist disfarçada de vídeo.
