# One image, two containers: the harness (default command) and the gate.
# The stage label finds the untagged images a build leaves behind:
#   docker image rm $(docker images -q -f dangling=true -f label=trial-history-sync=stage)
FROM node:22.23.5-bookworm AS zca-js
LABEL trial-history-sync=stage
WORKDIR /build
COPY scripts/build-zca-js.sh .
RUN bash build-zca-js.sh /build/zca-js

FROM node:22.23.5-bookworm-slim AS deps
LABEL trial-history-sync=stage
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22.23.5-bookworm-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=zca-js /build/zca-js/dist ./vendor/zca-js/dist
COPY --from=zca-js /build/zca-js/node_modules ./vendor/zca-js/node_modules
COPY --from=zca-js /build/zca-js/package.json /build/zca-js/.built-sha ./vendor/zca-js/
COPY package.json ./
COPY src ./src
COPY public ./public
# In the environment, so that `docker exec … node` is covered too.
ENV NODE_ENV=production \
    NODE_OPTIONS="--disallow-code-generation-from-strings --disable-warning=ExperimentalWarning"
USER node
CMD ["node", "src/main.ts"]
