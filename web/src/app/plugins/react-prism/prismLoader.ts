import Prism from 'prismjs';
import prismComponents from 'prismjs/components.json';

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

export const getPrismLanguageDeps = (id: string): string[] => languageDeps.get(id) ?? [];

export type PrismModuleLoader = (id: string) => Promise<unknown> | undefined;

export const createPrismLoader = (loadModule: PrismModuleLoader) => {
  const inFlight = new Map<string, Promise<boolean>>();

  const loadById = (id: string, stack: Set<string>): Promise<boolean> => {
    if (Prism.languages[id]) return Promise.resolve(true);
    const pending = inFlight.get(id);
    if (pending) return pending;
    if (stack.has(id)) return Promise.resolve(false);

    const nextStack = new Set(stack);
    nextStack.add(id);

    const task = (async () => {
      // Prism component files attach themselves to the global `Prism` object.
      (globalThis as { Prism?: typeof Prism }).Prism = Prism;
      const deps = getPrismLanguageDeps(id);
      for (const dep of deps) {
        // eslint-disable-next-line no-await-in-loop
        await loadById(dep, nextStack);
      }
      const modPromise = loadModule(id);
      if (!modPromise) return false;
      await modPromise;
      return Boolean(Prism.languages[id]);
    })().catch(() => {
      inFlight.delete(id);
      return false;
    });

    inFlight.set(id, task);
    return task;
  };

  return (lang: string): Promise<boolean> => {
    const id = resolvePrismLanguageId(lang);
    if (!id) return Promise.resolve(false);
    if (Prism.languages[lang] || Prism.languages[id]) return Promise.resolve(true);
    return loadById(id, new Set());
  };
};
