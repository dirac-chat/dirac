## Builder
FROM node:20.12.2-alpine3.18 as builder

WORKDIR /src

COPY .npmrc package.json package-lock.json /src/
COPY patches /src/patches
# folds is vendored and consumed via `file:folds`, so the directory must exist
# before `npm ci` links it. Copied here (ahead of the full source) to keep the
# install layer cacheable. Its prebuilt dist is committed; `prepare` is a no-op.
COPY folds /src/folds
RUN npm ci
COPY . /src/
ENV NODE_OPTIONS=--max_old_space_size=4096
# Displayed app version, passed from CI as "<package version>+<short sha>".
ARG DIRAC_APP_VERSION=""
ENV DIRAC_APP_VERSION=$DIRAC_APP_VERSION
RUN npm run build


## App
FROM nginx:1.29.3-alpine

COPY --from=builder /src/dist /app
COPY --from=builder /src/docker-nginx.conf /etc/nginx/conf.d/default.conf

RUN rm -rf /usr/share/nginx/html \
  && ln -s /app /usr/share/nginx/html
