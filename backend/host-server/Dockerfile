# The Dirac server: the backend and the web client in one image.
#
#   docker build -f backend/host-server/Dockerfile -t dirac-server \
#     --build-arg GITHUB_SHA="$(git rev-parse HEAD)" .
#
# from the root of the repository, with the SDK submodule checked out
# (the commit only shows on the About screen).
# Everything is built here, the web client's WebAssembly backend included
# (the page a server serves does not run it, but the web client does not
# build without it).

FROM rust:1.100-trixie AS build
# The version of .nvmrc, with its checksums from
# https://nodejs.org/dist/v<version>/SHASUMS256.txt.
ARG NODE_VERSION=26.13.1
ARG NODE_SHA256_AMD64=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
ARG NODE_SHA256_ARM64=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang lld xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; sum="$NODE_SHA256_AMD64" ;; \
      arm64) arch=arm64; sum="$NODE_SHA256_ARM64" ;; \
      *) echo "Give this architecture its Node.js checksum in the Dockerfile" >&2; exit 1 ;; \
    esac \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
 && echo "${sum}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
 && rm /tmp/node.tar.xz
ARG GITHUB_SHA=""
# How many compilers cargo runs at once (empty: one per core).
ARG CARGO_BUILD_JOBS=""
WORKDIR /src
COPY . .
# The toolchain backend/rust-toolchain.toml names, with its targets.
RUN cd backend && (rustup show active-toolchain || rustup toolchain install)
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    [ -n "$CARGO_BUILD_JOBS" ] || unset CARGO_BUILD_JOBS; \
    version="$(node scripts/build-backend-web.mjs --wasm-bindgen-version)" \
 && cargo install wasm-bindgen-cli --version "$version" --locked
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts && npm ci --prefix web
# The release profile keeps line tables for the apps' crash reports; the
# server's binary goes without them, which are most of its size.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/backend/target \
    [ -n "$CARGO_BUILD_JOBS" ] || unset CARGO_BUILD_JOBS; \
    node scripts/build-backend-web.mjs \
 && npm run build --prefix web \
 && cd backend \
 && cargo build --release -p dirac-host-server \
 && cp target/release/dirac-server /usr/local/bin/dirac-server \
 && strip --strip-debug /usr/local/bin/dirac-server

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --home-dir /data --shell /usr/sbin/nologin dirac \
 && mkdir -p /data /srv/dirac-web \
 && chown dirac:dirac /data \
 && chmod 700 /data
COPY --from=build /usr/local/bin/dirac-server /usr/local/bin/dirac-server
COPY --from=build /src/web/dist /srv/dirac-web
ENV DIRAC_SERVER_LISTEN=0.0.0.0:8787 \
    DIRAC_SERVER_DATA=/data \
    DIRAC_SERVER_WEB=/srv/dirac-web
USER dirac
VOLUME /data
EXPOSE 8787 3478/udp
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["dirac-server", "health"]
ENTRYPOINT ["dirac-server"]
