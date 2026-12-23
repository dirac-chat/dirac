import Prism from 'prismjs';
import prismComponents from 'prismjs/components.json';

// Else Prism colors every code block on the page by itself once it has loaded.
Prism.manual = true;

type LanguageMeta = {
  require?: string | string[];
  alias?: string | string[];
};

const rawLanguages = prismComponents.languages as Record<string, LanguageMeta | undefined>;

const aliasToId = new Map<string, string>();
const languageDeps = new Map<string, string[]>();

Object.entries(rawLanguages).forEach(([id, meta]) => {
  if (id === 'meta' || !meta) return;
  aliasToId.set(id, id);
  if (meta.alias) {
    const aliases = Array.isArray(meta.alias) ? meta.alias : [meta.alias];
    aliases.forEach((alias) => aliasToId.set(alias, id));
  }
  if (meta.require) {
    languageDeps.set(id, Array.isArray(meta.require) ? meta.require : [meta.require]);
  }
});

export const resolvePrismLanguageId = (lang: string): string | undefined => {
  const normalized = lang.trim().toLowerCase();
  if (!normalized || normalized === 'none') return undefined;
  return aliasToId.get(normalized);
};

// Components that are no language of their own but add tokens to one, such as
// `console` and `Math` in JavaScript or colors and units in CSS. No `require`
// names them, so each is loaded with the language it adds to, and before any
// language that is built on that one.
const languageExtras = new Map<string, string[]>([
  ['javascript', ['js-extras', 'js-templates']],
  ['css', ['css-extras']],
  ['php', ['php-extras', 'phpdoc']],
  ['csharp', ['xml-doc']],
  ['fsharp', ['xml-doc']],
  ['vbnet', ['xml-doc']],
]);

export const getPrismLanguageExtras = (id: string): string[] => languageExtras.get(id) ?? [];

// The languages whose extras have been added.
const extended = new Set<string>();

const isLoaded = (id: string): boolean =>
  Boolean(Prism.languages[id]) && (!languageExtras.has(id) || extended.has(id));

/** Whether nothing is left to load for a language: its grammar and its extras. */
export const isPrismLanguageLoaded = (lang: string): boolean => {
  const id = resolvePrismLanguageId(lang);
  return id ? isLoaded(id) : Boolean(Prism.languages[lang]);
};

export const getPrismLanguageDeps = (id: string): string[] => languageDeps.get(id) ?? [];

const inTurn = (ids: string[], load: (id: string) => Promise<unknown>): Promise<unknown> =>
  ids.reduce<Promise<unknown>>((before, id) => before.then(() => load(id)), Promise.resolve());

export type PrismModuleLoader = (id: string) => Promise<unknown> | undefined;

export const createPrismLoader = (loadModule: PrismModuleLoader) => {
  const inFlight = new Map<string, Promise<boolean>>();

  const loadById = (id: string, stack: Set<string>): Promise<boolean> => {
    if (isLoaded(id)) return Promise.resolve(true);
    const pending = inFlight.get(id);
    if (pending) return pending;
    if (stack.has(id)) return Promise.resolve(false);

    const nextStack = new Set(stack);
    nextStack.add(id);

    const task = (async () => {
      // Prism component files attach themselves to the global `Prism` object.
      (globalThis as { Prism?: typeof Prism }).Prism = Prism;
      if (!Prism.languages[id]) {
        await inTurn(getPrismLanguageDeps(id), (dep) => loadById(dep, nextStack));
        const modPromise = loadModule(id);
        if (!modPromise) return false;
        await modPromise;
      }
      if (!Prism.languages[id]) return false;
      await inTurn(getPrismLanguageExtras(id), async (extra) => {
        const deps = getPrismLanguageDeps(extra).filter((dep) => dep !== id);
        await inTurn(deps, (dep) => loadById(dep, nextStack));
        await loadModule(extra);
      });
      extended.add(id);
      return true;
    })().catch(() => {
      // Tried again by the next code block. Without its extras a language is
      // still highlighted.
      inFlight.delete(id);
      return Boolean(Prism.languages[id]);
    });

    inFlight.set(id, task);
    return task;
  };

  return (lang: string): Promise<boolean> => {
    const id = resolvePrismLanguageId(lang);
    if (!id) return Promise.resolve(false);
    return loadById(id, new Set());
  };
};
