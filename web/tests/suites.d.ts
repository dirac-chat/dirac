// Globals the browser suites read in the page: the test API a harness page
// puts on `window`, and the records and hooks a suite installs there itself
// before the app loads. Typed loosely; the harness pages are checked on their
// own (`tsconfig.harness.json`).
export {};

declare global {
  // Page code in the suites reads what a selector found as the HTML element
  // it expects (an image's `complete`, a row's `innerText`).
  interface Element {
    readonly complete: boolean;
    readonly dataset: DOMStringMap;
    readonly innerText: string;
    readonly isContentEditable: boolean;
    readonly naturalWidth: number;
    readonly src: string;
    readonly style: CSSStyleDeclaration;
    click(): void;
  }

  interface Window {
    accountsHandle: any;
    answerTakeover: any;
    autocompleteBlurs: any;
    avatarTests: any;
    backendHarness: any;
    bus: any;
    deletionWaits: any;
    done: any;
    editorTests: any;
    emojiUsageTests: any;
    fingers: any;
    freeValues: any;
    heard: any;
    heldDatabase: any;
    heldIndexFile: any;
    heldStore: any;
    hiddenListWrites: any;
    loginHarness: any;
    logout: any;
    lookedUp: any;
    lookup: any;
    mentionHarness: any;
    messageEditTests: any;
    mobileSurfaceTests: any;
    /** The mock backend's record (`exposeMockBackend` in `support/mockBackend.tsx`). */
    mockBackend: {
      calls(): { method: string; params: unknown; account: string | undefined }[];
      unhandled(): string[];
      answered(): number;
    };
    native: any;
    packManagement: any;
    packTests: any;
    releaseLocks: any;
    releaseOlderHub: any;
    releaseTake: any;
    releaseWorkerLock: any;
    removals: any;
    removed: any;
    searchHarness: any;
    takeoverAsked: any;
    testNotifications: any;
    __TAURI_INTERNALS__: any;
    testSounds: any;
    timelineTests: any;
    tokenTapFocuses: any;
    uiaHarness: any;
  }
}
