## Builder
FROM node:24.14.0-bookworm AS builder

WORKDIR /src

COPY .npmrc package.json package-lock.json /src/
COPY patches /src/patches
# folds is vendored and consumed via `file:folds`, so the directory must exist
# before `npm ci` links it. Copied here (ahead of the full source) to keep the
# install layer cacheable. Its prebuilt dist is committed; `prepare` is a no-op.
COPY folds /src/folds
# A registry connection reset can interrupt the response body even after npm's
# fetch retries. Retry the clean install twice; persistent failures still fail CI.
RUN for attempt in 1 2 3; do \
      npm ci --no-audit --no-fund && break; \
      if [ "$attempt" -eq 3 ]; then exit 1; fi; \
      sleep 10; \
    done
COPY . /src/
ENV NODE_OPTIONS=--max_old_space_size=4096
# Displayed app version = package.json version, suffixed with the short commit
# SHA when CI passes one (e.g. "1.4.6+a1b2c3d"). Computed here so the minimal
# CI shell never has to parse package.json. vite.config.js reads
# DIRAC_APP_VERSION for __APP_VERSION__.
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
