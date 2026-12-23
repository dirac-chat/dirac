// Which files Dirac opens as text, and in which language they are. The name of
// a file says more than its MIME type: most code is sent as `text/plain` or as
// bytes, and `.ts` as a video.

import { READABLE_TEXT_MIME_TYPES, normalizeMimeType } from './mimeTypes';

/** Files known by their whole name, with their language. */
const WHOLE_NAMES = new Map(
  Object.entries({
    dockerfile: 'dockerfile',
    containerfile: 'dockerfile',
    makefile: 'makefile',
    gnumakefile: 'makefile',
    'cmakelists.txt': 'cmake',
    justfile: 'just',
    caddyfile: 'caddy',
    jenkinsfile: 'groovy',
    vagrantfile: 'ruby',
    gemfile: 'ruby',
    rakefile: 'ruby',
    podfile: 'ruby',
    brewfile: 'ruby',
    pkgbuild: 'sh',
    'go.mod': 'gomod',
    'go.sum': 'gomod',
    'cargo.lock': 'toml',
    'poetry.lock': 'toml',
    'uv.lock': 'toml',
    '.bashrc': 'sh',
    '.bash_profile': 'sh',
    '.bash_aliases': 'sh',
    '.profile': 'sh',
    '.zshrc': 'sh',
    '.zshenv': 'sh',
    '.vimrc': 'vim',
    '.env': 'env',
    '.gitignore': 'ignore',
    '.gitattributes': 'ignore',
    '.dockerignore': 'ignore',
    '.npmignore': 'ignore',
    '.gitconfig': 'ini',
    '.gitmodules': 'ini',
    '.editorconfig': 'ini',
    '.npmrc': 'ini',
    '.prettierrc': 'json',
    '.eslintrc': 'json',
    license: '',
    copying: '',
    readme: '',
    authors: '',
    notice: '',
    changelog: '',
  })
);

/** Endings of text files. Each is a name of its language as well, or of none. */
const ENDINGS = new Set(
  [
    'adb ads ahk applescript asm astro awk bash bat bib bicep c cc cfg cjs clj cljc cljs cmake cmd',
    'cnf coffee conf cpp cs cshtml csproj css csv csx cts cu cxx d dart diff dts dtsi edn el elm env',
    'erb erl ex exs f90 f95 fish frag fs fsi fsx fx gd geojson glsl go gql gradle graphql groovy h',
    'har hbs hcl hh hlsl hpp hrl hs htm html hxx ics ini ino ipynb java jinja jl js json json5 jsonc',
    'jsonl jsx just kt kts less lhs lisp log lua m markdown md mdx me mjs mk ml mli mm mts ndjson',
    'nim nix njk nu pas patch php pl plist pm po pot prisma properties proto ps1 psd1 psm1 pug py pyi',
    'pyw qml r rb reg rkt rs rst s sass sbt sc scala scm scss service sh sol sql srt styl sv svelte',
    'svg swift tcl tex text tf tfvars thrift toml ts tsv tsx twig txt typ v vb vert vhd vhdl vim vtt',
    'vue wat webmanifest wgsl xaml xhtml xml xsd xsl yaml yml zig zsh',
  ].flatMap((line) => line.split(' '))
);

/** Endings whose language has another name, or that mean another one elsewhere. */
const OTHER_NAMES = new Map(
  Object.entries({ adoc: 'asciidoc', cl: 'opencl', cob: 'cobol', for: 'fortran', me: 'md' })
);

/**
 * The language of a file that can be shown as text (empty when it has none),
 * or undefined when the file is no text as far as one knows.
 */
export const textFileLanguage = (name: string, mimeType: string): string | undefined => {
  const plain = name.trim().toLowerCase();
  const whole = WHOLE_NAMES.get(plain) ?? (/^dockerfile\./.test(plain) ? 'dockerfile' : undefined);
  if (whole !== undefined) return whole;
  const dot = plain.lastIndexOf('.');
  const ending = dot < 0 ? '' : plain.slice(dot + 1);
  const other = OTHER_NAMES.get(ending);
  if (other !== undefined) return other;
  if (ENDINGS.has(ending)) return ending;
  const type = normalizeMimeType(mimeType) ?? '';
  if (!READABLE_TEXT_MIME_TYPES.includes(type)) return undefined;
  const kind = type.slice(type.lastIndexOf('/') + 1);
  return kind === 'plain' ? '' : kind.replace(/^x-/, '').replace(/^java-source,/, '');
};
