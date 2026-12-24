import { ComponentProps, ComponentType, createElement } from 'react';

/**
 * The client somebody signed in sees (`client/SignedInPages.tsx`), more than
 * half of the app's code, which the sign-in page does without. It is loaded
 * while the backend starts where there may be an account, and otherwise once
 * the sign-in page is there, so that signing in finds it loaded.
 */
type Pages = typeof import('./client/SignedInPages');

let pages: Pages | undefined;
let loading: Promise<void> | undefined;

/**
 * Loads the signed-in client, once. Nothing to wait for when it is there.
 * After a failure (a dropped connection) the next call loads it again.
 */
export const loadSignedIn = (): Promise<void> | undefined => {
  if (pages) return undefined;
  loading ??= import('./client/SignedInPages').then(
    (loaded) => {
      pages = loaded;
    },
    (error) => {
      loading = undefined;
      throw error;
    }
  );
  return loading;
};

/** Loads it where nobody waits for it yet: who does hears of a failure. */
export const loadSignedInAhead = (): void => {
  loadSignedIn()?.catch(() => undefined);
};

/** How long to wait before each further try of `loadSignedInForPage`. */
const TRY_AGAIN_MS = [500, 1500, 3000];

/**
 * Loads it for a page about to open, once a sign-in went through: a moment
 * without a connection then is no reason to say that something broke.
 */
export const loadSignedInForPage = (): Promise<void> | undefined =>
  TRY_AGAIN_MS.reduce<Promise<void> | undefined>(
    (tried, ms) =>
      tried?.catch(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
        await loadSignedIn();
      }),
    loadSignedIn()
  );

/** The database in which the browser's backend keeps the accounts. */
const REGISTRY = 'dirac-app';

/**
 * Loads it ahead where somebody may be signed in: the backend ran here
 * before. A browser new to the app gets the sign-in page first.
 */
export const loadSignedInForAccounts = async (inBrowser: boolean): Promise<void> => {
  if (inBrowser) {
    try {
      const known = await indexedDB.databases();
      if (!known.some(({ name }) => name === REGISTRY)) return;
    } catch {
      // Not told: loaded all the same.
    }
  }
  loadSignedInAhead();
};

type PageName = {
  [Name in keyof Pages]: Pages[Name] extends ComponentType<never> ? Name : never;
}[keyof Pages];

/**
 * A page of the signed-in client, for the routes under the one whose loader
 * waits for `loadSignedIn`: it is loaded whenever they show.
 */
export const signedInPage = <Name extends PageName>(name: Name) =>
  function SignedInPage(props: ComponentProps<Pages[Name]>) {
    if (!pages) throw new Error('The signed-in client is not loaded');
    return createElement(pages[name] as ComponentType<object>, props as object);
  };
