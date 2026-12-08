// Build an ordinary production bundle, with a test-only probe for the update
// hook and a different hash on the lazily loaded syntax highlighter.
import { build } from 'vite';
import { fileURLToPath } from 'node:url';

const [outDir, version] = process.argv.slice(2);
const web = new URL('../../', import.meta.url);
const entry = fileURLToPath(new URL('src/index.tsx', web));
const highlighter = fileURLToPath(new URL('src/app/plugins/react-prism/ReactPrism.tsx', web));

process.env.DIRAC_APP_VERSION = version;
process.env.GITHUB_SHA = (version.endsWith('.1') ? 'a' : 'b').repeat(40);
await build({
  configFile: fileURLToPath(new URL('vite.config.js', web)),
  logLevel: 'warn',
  build: { outDir },
  plugins: [
    {
      name: 'observe-web-update',
      transform(code, id) {
        if (id === entry) {
          return `${code}
          import { useWebUpdateAvailable } from './app/state/webUpdate';
          function UpdateProbe() {
            window.diracUpdateProbe = useWebUpdateAvailable();
            return null;
          }
          createRoot(document.createElement('div')).render(React.createElement(UpdateProbe));
        `;
        }
        if (id === highlighter) {
          return `${code}\nwindow.diracLoadedHighlighter = ${JSON.stringify(version)};\n`;
        }
        return undefined;
      },
    },
  ],
});
