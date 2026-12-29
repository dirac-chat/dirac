// Globals the browser suites read in the page.
//
// A harness page declares the API it puts on `window` with its type
// (`declare global`), and these imports bring those declarations in, from
// the harness project's output (`tsconfig.harness.json`): a suite calling a
// helper that is gone, or with the wrong arguments, fails the check.
import type {} from './app-screens.harness';
import type {} from './app-questions.harness';
import type {} from './support/mockApp';
import type {} from './backend.harness';
import type {} from './call-share.harness';
import type {} from './client-pages.harness';
import type {} from './code-blocks.harness';
import type {} from './card-parts.harness';
import type {} from './crypto-dialogs.harness';
import type {} from './device-settings.harness';
import type {} from './emoji-board.harness';
import type {} from './emoji-usage.harness';
import type {} from './explore-rooms.harness';
import type {} from './hooks.harness';
import type {} from './inline-preview.harness';
import type {} from './login-switch.harness';
import type {} from './main-view.harness';
import type {} from './near-viewport.harness';
import type {} from './own-pack.harness';
import type {} from './pack-management.harness';
import type {} from './pack-media.harness';
import type {} from './preview-strip.harness';
import type {} from './quick-switcher.harness';
import type {} from './received-pictures.harness';
import type {} from './page-parts.harness';
import type {} from './room-options.harness';
import type {} from './preferences.harness';
import type {} from './shared-helpers.harness';
import type {} from './shared-state.harness';
import type {} from './settings-values.harness';
import type {} from './shell.harness';
import type {} from './space-rooms.harness';
import type {} from './sign-in.harness';
import type {} from './support/mockBackend';
import type {} from './text-editor.harness';
import type {} from './timeline-paging.harness';
import type {} from './top-banner.harness';
import type {} from './uia-fallback.harness';
import type {} from './whole-app.harness';

// What is left is untyped: the records and hooks a suite installs on
// `window` itself before the app loads, and the APIs of harness pages that
// build them inline (avatar-media, editor, message-edit, mobile-surfaces,
// recent-mentions, timeline-touch). Such a page gets its global typed by
// declaring it, and its line here goes.

/**
 * Holds the page's preparation of attachments where the uploads suite says
 * (see `barrier` there).
 */
type PreparationBarrier = {
  thumbnails: boolean;
  heldThumbnails: (() => void)[];
  stageFile: string | undefined;
  heldStage: (() => void) | undefined;
  staged: string[];
  release(): void;
};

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

  /** How WebKit makes touches: not by their constructor. */
  interface Document {
    createTouch(
      view: Window,
      target: EventTarget,
      identifier: number,
      pageX: number,
      pageY: number,
      screenX: number,
      screenY: number
    ): Touch;
    createTouchList(...touches: Touch[]): Touch[];
  }

  interface Window {
    /** `support/touch.mjs`: the fingers on the page, and what makes their touches. */
    testFingers?: { target: Element; x: number; y: number }[];
    moveFingers: (move: { type: string; names: string[]; points: number[][] }) => void;
    makeTouch: (
      finger: { target: EventTarget; x: number; y: number; id?: number },
      index?: number
    ) => Touch;
    touchList: (touches: Touch[]) => Touch[];
    /** `main-view-rail`: the spaces in every order they stood in. */
    ordersSeen: string[];
    /** The emoji board suite's: what the line at the bottom of the board shows. */
    shownLine: () => string | undefined;
    /** And after how many ms a button at its side said its name. */
    tipAfter: Promise<number>;
    /**
     * The switch action of a development build (`useSwitchAccount`), for
     * the account-switch suite.
     */
    diracSwitchAccount: import('../src/app/hooks/useSwitchAccount').SwitchAccount;
    /** Hands a development build a share, as the Android app takes one. */
    diracTestShare: (files: File[], text?: string, receivedAt?: number) => void;
    /** The editor-caret suite's: names the places of a selection as the browser does again. */
    nameRightly: () => void;
    /** The bundles suite's handle on the `accounts` stream. */
    accountsHandle?: number;
    /** The stand-ins of the apps' own commands, for the preferences suite. */
    androidApp: any;
    desktopApp: any;
    /** What a stand-in of the browser's question answers. */
    answer: any;
    /** The addresses opened in new tabs. */
    opened: any;
    answerTakeover: any;
    autocompleteBlurs: any;
    avatarTests: any;
    bus: any;
    busy: any;
    /**
     * Whether Home's Notifications showed a row, frame by frame, for the
     * message-details suite.
     */
    calledFrames: boolean[];
    contextHits: (string | null)[];
    /** What `support/controls.mjs` puts in the pages it looks at. */
    controlsOf: any;
    tabWalk: any;
    said: { text: string; live: string }[];
    clipboardAsked: string[];
    /** What a right click met in the page (`support/rightClick.mjs`). */
    clickRecord?: { lines: string[]; stop: () => void };
    copies: any;
    copied: any;
    splashes: any;
    tapped: any;
    /** What the rows were made of, for the main-view-row suite. */
    parts: Set<Element>;
    composerCopy: any;
    deletionWaits: any;
    deleteMention: any;
    done: any;
    /**
     * When the open room's first rows showed and when it was placed, for
     * the reload-history suite.
     */
    diracOpening?: { rowsAt?: number; placedAt?: number; scrollTop?: number; rows?: number };
    /** What the first-paint suite saw on each frame. */
    firstPaintFrames: { time: number; corner: string; center: string }[];
    editorTests: any;
    /** The fewest rows of a list beside a room, frame by frame (`BesideList.watch`). */
    fewestSaid: number;
    fewestShown: number;
    fingers: any;
    firstNameColors: any;
    /** What had the focus as a list beside a room came and went (main-view-pins). */
    focusSeen: string[];
    freeValues: any;
    /** What the page took away while the lists suite looked. */
    gone: (string | null)[];
    /** What the rail and a room list have shown, one after the other. */
    placesSeen: { rail: string[]; list: string[] };
    heard: any;
    heldDatabase: any;
    pruneStarted: boolean;
    pruneStore: IDBDatabase;
    heldIndexFile: any;
    heldRoomVia: any;
    heldStore: any;
    heldVia: any;
    hiddenListWrites: any;
    holdVia: any;
    emptyVia: boolean;
    holdThumbnail: boolean;
    held: any;
    heldCount: any;
    indexLockGranted: any;
    refuse: (method: string) => void;
    sendTxnIds: (string | undefined)[];
    sendMethods: string[];
    typingRequests: { at: number; typing: boolean }[];
    typingSamples: { at: number; room: boolean; row: boolean }[];
    typingSampler: ReturnType<typeof setInterval>;
    holdRoomVia: any;
    logout: any;
    lookedUp: any;
    lookup: any;
    /** The parts of the page the settings-layout suite follows, and where they are now. */
    layoutParts: Record<string, HTMLElement | null>;
    layoutNow: () => any;
    /** The call-layers suite's stand-in for Element Call: when it loaded, and the presses it took. */
    loadedAt: number;
    presses: number;
    /** Whether the page was handed the press on Register (sign-up). */
    pressed: boolean;
    mentionHarness: any;
    messageEditTests: any;
    mobileSurfaceTests: any;
    navigations: string[];
    repliesSeen: Record<string, number>;
    preparation?: PreparationBarrier;
    releaseIndexLock: any;
    /** The films of the players that came, and how many of them had none (main-view-previews). */
    players: string[];
    refusals: number;
    previewAsks: any;
    releaseLocks: any;
    refuseClipboard: any;
    release: any;
    releaseOlderHub: any;
    releaseRoomVia: any;
    releaseTake: any;
    releaseVia: any;
    releaseThumbnail?: () => void;
    releaseImageTrial?: () => void;
    restoreDecode: () => void;
    /** Frames in which the room stood there before the thread (main-view-results). */
    roomShown: number;
    releaseWorkerLock: any;
    removals: any;
    removed: any;
    /** Where a message stood after each change of the page (main-view-timeline). */
    stood: number[];
    takeoverAsked: any;
    testNotifications: any;
    testSounds: any;
    /** What the played service worker shows, and a click on one of those. */
    workerNotices(): { title: string; body: string }[];
    pressWorkerNotice(title: string): Promise<unknown>;
    timelineFocus?: { roomId: string; kind: 'event' | 'live' | 'thread' };
    timelineTests: any;
    tokenTapFocuses: any;
    unloadReplyOf: any;
    watching: number;
  }
}
