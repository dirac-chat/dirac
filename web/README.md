# Dirac web client

This directory holds Dirac's web client (React, TypeScript, Vite). The desktop and Android apps display the same client. For what Dirac is, downloads, the desktop build and the documentation, see the [root README](../README.md).

## Develop

Run these from `web/`, with the Node.js version in `.nvmrc`. The client in a browser needs the backend package in `backend-pkg/` first: run `npm run backend:web` in the repository root once, and again after any change in `backend/` (see the [root README](../README.md#build-from-source)).

```sh
npm ci              # install dependencies
npm start           # Vite dev server on http://localhost:8080
npm run build       # production build in dist/
npm test            # unit tests (src/**/*.test.ts)
npm run typecheck   # TypeScript check
```

The browser suites are described in [tests/README.md](tests/README.md) and the performance tooling in [perf/README.md](perf/README.md).

## Self-hosting

Build the backend package and the client and serve `dist/` as static files, with a fallback to `index.html` for paths that do not match a file. [contrib/](contrib/) has sample server configurations. They send the headers of [public/_headers](public/_headers), which keep other sites from showing the client in a frame or holding on to its window: send the same from any other server, and take them again when you update the client. A file that is there is always answered with itself, `sso-return.html` among them, where signing in through a provider ends. Serve `.wasm` files as `application/wasm`.

[config.json](config.json) is the runtime configuration: the app name, the homeserver list and default, the featured rooms and servers, and the router mode. The build copies it into `dist/`, where it can be edited without rebuilding. With `hashRouter.enabled` set to `true`, the default, routes live behind `/#/` and the app also works without the `index.html` fallback.

To serve the client from a subdirectory, set `base` in [build.config.ts](build.config.ts) and rebuild.
