# OpenWizard server in a container: the engine and the built interface, the AI CLIs beside them, everything kept in /data.
#
#   docker build -t openwizard .
#   docker run -d --name openwizard --restart unless-stopped \
#     -p 127.0.0.1:4420:4420 -v openwizard-data:/data \
#     -e OPENWIZARD_PUBLIC_URL=https://ow.exemplo.com openwizard
#   docker logs openwizard                                  # the pairing link and code
#   docker exec openwizard openwizard pair --role owner     # a new one later
#
# CLIS picks which AI CLIs come in the image (empty: none).

FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-bookworm-slim
ARG CLIS="@anthropic-ai/claude-code @openai/codex"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && if [ -n "$CLIS" ]; then npm install -g --no-audit --no-fund $CLIS; fi \
  && mkdir -p /data/home && chown -R node:node /data
# The engine needs nothing from node_modules at run time: dist/ is the whole app.
COPY --from=build /src/dist /app/dist
RUN printf '#!/bin/sh\nexec node /app/dist/engine/cli.js "$@"\n' > /usr/local/bin/openwizard && chmod 755 /usr/local/bin/openwizard
# The CLIs' logins live in HOME: on the volume, so they survive a new image.
ENV OPENWIZARD_HOME=/data OPENWIZARD_HOST=0.0.0.0 OPENWIZARD_PORT=4420 HOME=/data/home
USER node
VOLUME /data
EXPOSE 4420
ENTRYPOINT ["openwizard"]
CMD ["serve"]
