# Self-hosting image: builds the web client and serves it with nginx on port 80.
# The client needs the backend package in backend-pkg/, which this image does
# not build: run `npm run backend:web` in the repository root first, then
# build the image from this directory:
#   docker build -t dirac-web .

## Builder
# Keep the Node.js version in step with .nvmrc.
FROM node:26.13.1-bookworm AS builder

WORKDIR /src

COPY .npmrc package.json package-lock.json /src/
COPY patches /src/patches
# folds is vendored and consumed via `file:folds`, so the directory must exist
# before `npm ci` links it. Copied here (ahead of the full source) to keep the
# install layer cacheable. Its prebuilt dist is committed, so nothing is built.
COPY folds /src/folds
# A registry connection reset can interrupt the response body even after npm's
# fetch retries. Retry the clean install twice; a persistent failure still
# fails the build.
RUN for attempt in 1 2 3; do \
      npm ci --no-audit --no-fund && break; \
      if [ "$attempt" -eq 3 ]; then exit 1; fi; \
      sleep 10; \
    done
COPY . /src/
ENV NODE_OPTIONS=--max_old_space_size=4096
# Displayed app version = package.json version, suffixed with a short commit
# SHA when one is given with `--build-arg GIT_SHA=...` (e.g. "1.4.6+a1b2c3d").
# vite.config.js reads DIRAC_APP_VERSION for __APP_VERSION__.
ARG GIT_SHA=""
RUN VERSION="$(node -p "require('./package.json').version")" && \
    if [ -n "$GIT_SHA" ]; then VERSION="$VERSION+$GIT_SHA"; fi && \
    DIRAC_APP_VERSION="$VERSION" npm run build


## App
FROM nginx:1.29.3-alpine

COPY --from=builder /src/dist /app
COPY --from=builder /src/docker-nginx.conf /etc/nginx/conf.d/default.conf

RUN rm -rf /usr/share/nginx/html \
  && ln -s /app /usr/share/nginx/html
