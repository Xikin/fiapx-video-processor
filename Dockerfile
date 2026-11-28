# syntax=docker/dockerfile:1
# ffmpeg estático (sem bibliotecas do sistema): a mesma versão em qualquer ambiente.
FROM mwader/static-ffmpeg:7.1@sha256:a8090df5f5608daef387e1b2e93b98aaacb4d92153ad904e7d715c725724fca4 AS ffmpeg

# Node fixado por digest, como o ffmpeg: o mesmo build gera a mesma imagem, e a troca
# de versão chega por PR do Dependabot (que atualiza tag e digest juntos), não às cegas.
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci

FROM deps AS builder
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS runner
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp FFMPEG_PATH=/usr/local/bin/ffmpeg PASTA_TEMPORARIA=/tmp
# UID/GID fixos: o Kubernetes (runAsNonRoot) só confirma que não é root com um usuário numérico.
# npm, corepack e yarn vêm na imagem base mas não são usados em execução: removê-los tira do
# contêiner as vulnerabilidades das dependências deles e reduz a superfície.
RUN addgroup -S -g 10001 app && adduser -S -u 10001 -G app app \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
# Código e dependências ficam do root (só leitura para o usuário app): se um vídeo
# malicioso comprometer o processo, ele não consegue alterar o próprio código para
# continuar no contêiner. O único lugar gravável é a pasta temporária (/tmp).
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./
USER 10001:10001
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD ["wget", "-q", "--spider", "http://localhost:3001/health"]
CMD ["node", "dist/main.js"]
