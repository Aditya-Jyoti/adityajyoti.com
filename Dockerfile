# syntax=docker/dockerfile:1
# The static site: Astro build, served by unprivileged nginx on :8080.
# The messages backend is separate (server/Dockerfile).

FROM node:24-alpine AS build
WORKDIR /src
ENV ASTRO_TELEMETRY_DISABLED=1
# Same pnpm as the lockfile was made with, so a new major cannot change how
# installs behave under us.
RUN corepack enable && corepack prepare pnpm@11.1.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
