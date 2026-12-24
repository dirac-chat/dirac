import { Chance, chanceOf, seedOf } from './chance';
import { Crumb } from './drift';
import { Edge, KINDS, Kind, Words, findCards, findEdges, readWords } from './edges';
import { Fall, Ground, Push, STRIP } from './fall';
import { Heap, make } from './heap';
import { Flakes } from './paint';
import { Panes } from './panes';
import { Box, Panel, findClear, findPanels, leaveIfAlone, takesSnow } from './panels';
import { Air, Pace } from './pace';
import { Powder } from './powder';
import { Scroller } from './scroller';
import { Weather } from './weather';
import * as css from './Snowfall.css';

/** How far past the window edges are looked for, for the next scroll to find snow there. */
const AROUND = 500;
/** The most flakes there ever are, and the most loose crumbs. */
const MOST_FLAKES = 1400;
const MOST_CRUMBS = 220;
/** How many heaps out of sight are remembered. */
const KEPT = 80;
/** After this long without a sign of the user it stops falling: in another window, and in this one. */
const AWAY_MS = 90_000;
const IDLE_MS = 5 * 60_000;
/** How long the window is left alone between two looks at its edges, at least. */
const LOOK_MS = 260;
/** And in proportion to what a look costs here. */
const LOOK_SHARE = 30;
/** How long nothing has to scroll before the edges are measured again. */
const RESTS_MS = 180;
/** If a frame takes longer than this while something scrolls, the snow is in the way for a while. */
const STRAINED_MS = 11;
const STRAINED_FOR_MS = 60_000;
/** How long the snow still drifts quickly after a movement of the pointer. */
const STIRRED_FOR_MS = 800;
/** How long the last snow takes to go once it is turned off. */
const MELT_S = 4.5;
/** Falling snow as faint as this is not seen any more. */
const LEAST_SEEN = 0.02;
/** Sending a message stirs the snow on the box it came from if it shows this soon. */
const SENT_MS = 1500;

const TIMELINE = '[data-testid="timeline"]';
const MARKS = ['data-snow-under', 'data-snow-beside', 'data-snow-ground', 'data-snow-clear'];

const isLight = () => getComputedStyle(document.documentElement).colorScheme !== 'dark';

const fills = (element: Element, share: number, view: Box): boolean => {
  const { width, height } = element.getBoundingClientRect();
  return width * height > share * view.right * view.bottom;
};

/** A call with a picture, a picture that fills the window, or a page that fills a phone's. */
const isTaken = (view: Box): boolean => {
  const named = (name: string) => Array.from(document.getElementsByTagName(name));
  const over = document.getElementById('portalContainer');
  return (
    [...named('iframe'), ...named('video')].some(
      (element) => !element.closest('[data-item-id]') && fills(element, 0.3, view)
    ) ||
    (!!over?.childElementCount &&
      Array.from(over.querySelectorAll('img, video, canvas')).some((one) =>
        fills(one, 0.2, view)
      )) ||
    // What fills a phone stands beside the app itself.
    Array.from(document.body.children).some(
      (one) => one.hasAttribute('data-mobile-fullscreen') && fills(one, 0.98, view)
    )
  );
};

const isTimeline = (content: Element): boolean => !!content.parentElement?.matches(TIMELINE);

export type SceneOptions = {
  /** The snow was on already when the app came up: it has been snowing for a while. */
  since: boolean;
  /** Nothing moves: the snow only lies. */
  still: boolean;
  /** A phone, or running on a battery: less of it. */
  sparing: boolean;
  /** However little the machine has to spare. */
  steady: boolean;
  /** Something went wrong in it: it has to be ended. */
  onFault: () => void;
};

type Pointer = { x: number; y: number; at: number; vx: number; vy: number };

/**
 * The snow over the app. It falls in one world as large as the window, seen
 * through a canvas in each panel that lies over the panel's color and under
 * everything the panel holds. What lies on edges is drawn beside each edge,
 * at the same depth, so that the browser itself carries it as things move.
 */
export class Scene implements Ground {
  private readonly root: HTMLElement;

  private readonly options: SceneOptions;

  private readonly chance: Chance = chanceOf(Date.now());

  private readonly weather = new Weather(this.chance);

  private readonly fall = new Fall(MOST_FLAKES, this.chance);

  private readonly powder = new Powder(MOST_CRUMBS, this.chance);

  private readonly pace: Pace;

  private readonly panes = new Panes();

  private flakes?: Flakes;

  private heaps = new Map<string, Heap>();

  /** The heaps in the window, which snow can land on now. */
  private near: Heap[] = [];

  /** What the heaps are drawn in: one in each element that carries some. */
  private readonly sheets = new Map<HTMLElement, SVGSVGElement>();

  /** The messages that were there at the last look. */
  private readonly rows = new WeakSet<Element>();

  /** How the snow lay on edges that are out of sight. */
  private readonly kept = new Map<string, Float32Array>();

  private scrollers = new Map<HTMLElement, Scroller>();

  private saying: Scroller[] = [];

  private readonly scrollerFor = new WeakMap<Element, HTMLElement | null>();

  /** Where words stand that do not scroll. */
  private words?: Words;

  private view: Box = { left: 0, top: 0, right: 0, bottom: 0 };

  private taken = false;

  private frame?: number;

  /** Between two frames it sleeps for so long that the browser does nothing for it. */
  private sleep?: number;

  /** When the last frame was drawn; none was since it began to run. */
  private last?: number;

  private frames = 0;

  /** When the frame began that is timed as a whole. */
  private timed?: number;

  private settled = 0;

  // When it looks at the window next: a timer, then `words` and `edges`, one task each.
  private lookAt?: number | 'words' | 'edges';

  /** Whether something changed between the two. */
  private changed = false;

  private looked = -Infinity;

  private looks = 0;

  private cost = 0;

  /** What scrolled since the last frame, and when anything did last. */
  private readonly moved = new Set<HTMLElement>();

  private scrolledAt = -Infinity;

  /** When a frame took too long the last time while something scrolled. */
  private strainedAt = -Infinity;

  private rests?: number;

  private pushes: Push[] = [];

  /** When the pointer moved the air the last time. */
  private stirredAt = -Infinity;

  private pointer?: Pointer;

  private sentAt = -Infinity;

  private usedAt = performance.now();

  /** From 0 to 1: how much of the falling snow is seen. */
  private strength = 0;

  /** The first flakes of a snowfall that has just begun leave more behind. */
  private first: number;

  private melting?: { left: number; then: () => void };

  private readonly undo: (() => void)[] = [];

  private readonly after = new MessageChannel();

  private readonly sizes = new ResizeObserver((entries) =>
    this.safely(() => this.onSizes(entries))
  );

  private readonly watched = new Set<Element>();

  constructor(root: HTMLElement, options: SceneOptions) {
    this.root = root;
    this.options = options;
    this.pace = new Pace(options.sparing);
    this.first = options.since ? 1 : 7;
    this.after.port1.onmessage = () => this.safely(() => this.afterFrame());
    this.listen();
    this.lookAtWords();
    this.lookAtEdges();
    if (options.since) {
      const count = this.fall.wanted(this.pace.share);
      while (this.fall.count < count) this.fall.add(true);
    }
    this.run();
  }

  // --- What it is told -------------------------------------------------------

  private listen() {
    const on = <Name extends keyof WindowEventMap>(
      target: Window | Document,
      name: Name,
      run: (event: WindowEventMap[Name]) => void
    ) => {
      const listener = run as EventListener;
      target.addEventListener(name, listener, { passive: true, capture: true });
      this.undo.push(() => target.removeEventListener(name, listener, { capture: true }));
    };
    const used = () => {
      this.usedAt = performance.now();
      this.run();
    };
    on(document, 'scroll', ({ target }) => {
      if (!(target instanceof HTMLElement) || !this.scrollers.has(target)) return;
      // How far it is now is read after the next frame of the snow, when it costs nothing.
      if (!this.options.still) this.moved.add(target);
      this.scrolledAt = performance.now();
      if (this.rests === undefined) this.restedSoon(RESTS_MS);
      this.run();
    });
    on(window, 'pointermove', (event) => {
      if (event.pointerType === 'mouse') this.follow(event);
      used();
    });
    on(window, 'pointerdown', used);
    on(window, 'keydown', (event) => {
      if (event.key === 'Enter') this.sentAt = performance.now();
      used();
    });
    on(window, 'focus', used);
    on(window, 'resize', () => this.soon(60));
    on(document, 'visibilitychange' as 'focus', () => {
      if (document.visibilityState === 'hidden') this.halt();
      else used();
    });
    on(window, 'click', ({ target }) => {
      if (target instanceof Element && target.closest('[data-testid="room-composer"] button')) {
        this.sentAt = performance.now();
      }
      this.soon(120);
    });
    const changes = new MutationObserver((all) => {
      const own = ({ target }: MutationRecord) =>
        target instanceof Element && !!target.closest('[data-snow]');
      // At once, before the next frame is drawn.
      all.forEach(({ target, removedNodes }) => {
        if (removedNodes.length > 0 && target instanceof Element) leaveIfAlone(target);
      });
      if (!all.every(own)) this.soon(140);
    });
    changes.observe(this.root, { childList: true, subtree: true, attributeFilter: ['inert'] });
    const over = document.getElementById('portalContainer');
    if (over) changes.observe(over, { childList: true, subtree: true });
    changes.observe(document.body, { childList: true });
    const theme = new MutationObserver(() => {
      this.flakes = undefined;
      this.run();
    });
    theme.observe(document.documentElement, { attributeFilter: ['class'] });
    this.undo.push(
      () => changes.disconnect(),
      () => theme.disconnect(),
      () => this.sizes.disconnect(),
      () => this.after.port1.close()
    );
  }

  private follow({ clientX: x, clientY: y }: PointerEvent) {
    const at = performance.now();
    const before = this.pointer;
    const seconds = before ? (at - before.at) / 1000 : 0;
    // Its speed, evened out over the last movements.
    const speed = (was: number, by: number) =>
      seconds > 0 && seconds < 0.12 ? was * 0.5 + (by / seconds) * 0.5 : 0;
    this.pointer = {
      x,
      y,
      at,
      vx: before ? speed(before.vx, x - before.x) : 0,
      vy: before ? speed(before.vy, y - before.y) : 0,
    };
  }

  /** Something may stand elsewhere: it is measured again once a frame is over. */
  private soon(ms: number) {
    if (this.lookAt === 'edges') this.changed = true;
    if (this.lookAt !== undefined) return;
    const pause = Math.max(LOOK_MS, this.cost * LOOK_SHARE) - (performance.now() - this.looked);
    this.lookAt = window.setTimeout(() => {
      window.requestAnimationFrame(() => {
        this.lookAt = 'words';
        this.after.port2.postMessage(0);
      });
    }, Math.max(ms, pause));
  }

  /** Looks at what scrolling brought into the window, once it rests. */
  private restedSoon(ms: number) {
    this.rests = window.setTimeout(() => {
      this.rests = undefined;
      const left = this.scrolledAt + RESTS_MS - performance.now();
      if (left > 0) this.restedSoon(left);
      else this.soon(0);
    }, ms);
  }

  private get scrolls(): boolean {
    return performance.now() - this.scrolledAt < RESTS_MS;
  }

  /**
   * Runs when a frame has been drawn: all is laid out then, and what is read
   * makes the browser lay out nothing.
   */
  private afterFrame() {
    if (this.timed !== undefined) {
      const took = performance.now() - this.timed;
      if (!this.scrolls) this.pace.took(took);
      else if (took > STRAINED_MS) this.strainedAt = performance.now();
      this.timed = undefined;
    }
    if (this.moved.size > 0) {
      const now = performance.now();
      this.scrollers.forEach((scroller) => {
        if (this.moved.has(scroller.element)) this.scrolled(scroller, now);
      });
      this.moved.clear();
    }
    if (this.lookAt === 'words') {
      // Nothing is measured while something scrolls; it is once that rests.
      if (this.scrolls) this.lookAt = undefined;
      else {
        this.lookAtWords();
        this.lookAt = 'edges';
        this.after.port2.postMessage(0);
      }
    } else if (this.lookAt === 'edges') {
      this.lookAt = undefined;
      this.lookAtEdges();
      if (this.changed) this.soon(0);
      this.changed = false;
      this.run();
    }
  }

  private onSizes(entries: ResizeObserverEntry[]) {
    entries.forEach(({ target }) => {
      const heap = Array.from(this.heaps.values()).find(({ element }) => element === target);
      if (heap && !heap.scroller) this.raise(heap);
    });
    const sent = performance.now() - this.sentAt < SENT_MS;
    if (sent && entries.some(({ target }) => isTimeline(target))) {
      this.sentAt = -Infinity;
      this.sent();
    }
    this.soon(80);
  }

  // --- What stands where -----------------------------------------------------

  // It is measured in two tasks, each in one go.

  private panels: Panel[] = [];

  /** Finds the panels and what scrolls in them, and measures where words stand. */
  private lookAtWords() {
    const began = performance.now();
    const view = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const around = { ...view, top: -AROUND, bottom: view.bottom + AROUND };
    this.view = view;
    const { panels, scrolling } = findPanels(this.root, view);
    this.panels = panels;
    const timelines = this.root.querySelectorAll<HTMLElement>(TIMELINE);
    const rail = this.root.querySelectorAll<HTMLElement>('[data-testid="rail-scroll"]');
    this.scrollers = new Map();
    [...scrolling, ...timelines, ...rail].forEach((element) => {
      if (this.scrollers.has(element)) return;
      const words = new Words(around);
      readWords(element, around, words);
      this.scrollers.set(element, new Scroller(element, words));
    });
    this.saying = Array.from(this.scrollers.values());
    this.words = new Words(around);
    readWords(this.root, view, this.words, new Set(this.scrollers.keys()));
    this.fall.resize(view.right, view.bottom);
    this.fall.crowded = this.crowds();
    this.cost = performance.now() - began;
  }

  /** Finds and measures the edges, and puts everything where it belongs. */
  private lookAtEdges() {
    const began = performance.now();
    this.looks += 1;
    const { view } = this;
    this.taken = isTaken(view);
    const clear = findClear(this.root, view);
    const edges = findEdges(this.root, { ...view, top: -AROUND, bottom: view.bottom + AROUND });
    const timelines = this.root.querySelectorAll(TIMELINE);
    if (timelines.length === 0) {
      const page = this.root.querySelector('[data-testid="client-layout"] > :nth-child(2)');
      if (page) edges.push(...findCards(page, view));
    }
    const spots = edges.map(({ element }) => this.scrollerOf(element));
    this.scrollers.forEach((scroller) => scroller.read());
    // Some of them may have been put away since they were found.
    this.panels = this.panels.filter(({ host }) => takesSnow(host, this.root));
    // From here on what is measured is only where the snow itself came to lie.
    this.panels.forEach(({ host }) => host.setAttribute('data-snow-under', ''));
    clear.forEach((element) => element.setAttribute('data-snow-clear', ''));
    const empty = !this.options.still && this.panes.put(this.panels, this.pace.scale);
    // Not only with the next frame: the snow would be gone until then.
    if (empty && this.runs) this.paint();
    this.setHeaps(edges, spots);
    timelines.forEach((timeline) => {
      timeline.querySelectorAll('[data-item-id]').forEach((row) => this.rows.add(row));
    });
    this.watch();
    this.looked = performance.now();
    this.cost += this.looked - began;
  }

  /** How much of each strip of the window words fill. */
  private crowds(): Float32Array {
    const { right, bottom } = this.view;
    const strips = new Float32Array(Math.ceil(right / STRIP));
    const lines = Math.max(1, Math.ceil(bottom / 45));
    for (let strip = 0; strip < strips.length; strip += 1) {
      for (let line = 0; line < lines; line += 1) {
        if (this.quiet((strip + 0.5) * STRIP, (line + 0.5) * 45)) strips[strip] += 1 / lines;
      }
    }
    return strips;
  }

  private scrollerOf(element: HTMLElement): HTMLElement | undefined {
    const known = this.scrollerFor.get(element);
    if (known === null || known?.contains(element)) return known ?? undefined;
    let found = element.parentElement;
    while (found && found !== this.root && !/auto|scroll/.test(getComputedStyle(found).overflowY)) {
      found = found.parentElement;
    }
    const scroller = found === this.root ? null : found;
    this.scrollerFor.set(element, scroller);
    return scroller ?? undefined;
  }

  private sheetIn(host: HTMLElement, upon: boolean): SVGSVGElement {
    const known = this.sheets.get(host);
    if (known?.isConnected) return known;
    const sheet = make('svg', upon ? `${css.Sheet} ${css.Upon}` : css.Sheet);
    sheet.dataset.snow = 'lying';
    sheet.setAttribute('width', '1');
    sheet.setAttribute('height', '1');
    sheet.setAttribute('aria-hidden', 'true');
    sheet.setAttribute('focusable', 'false');
    if (!host.hasAttribute('data-snow-under')) host.setAttribute('data-snow-beside', '');
    const canvas = host.querySelector(':scope > canvas[data-snow]');
    if (canvas) canvas.after(sheet);
    else host.prepend(sheet);
    this.sheets.set(host, sheet);
    return sheet;
  }

  private setHeaps(edges: Edge[], spots: (HTMLElement | undefined)[]) {
    const placed: { heap: Heap; sheet: SVGSVGElement }[] = [];
    edges.forEach((found, index) => {
      const { most, bare, sunk } = KINDS[found.kind];
      const spot = spots[index];
      const scroller = spot && this.scrollers.get(spot);
      // Where it was when the words were measured.
      const edge = { ...found, top: found.top + (scroller?.by ?? 0) };
      const host = edge.host ?? edge.element.closest<HTMLElement>('[data-snow-under]');
      if (!host) return;
      scroller?.element.setAttribute('data-snow-ground', '');
      // A tile stands on a card with a color of its own.
      const upon = edge.kind === 'tile';
      if (upon) host.setAttribute('data-snow-ground', '');
      const low = (scroller ? scroller.words : this.words)?.over(edge, most + 4) ?? [];
      const shape = { width: edge.right - edge.left, corner: edge.corner, most, bare, low };
      let heap = this.heaps.get(edge.key);
      if (heap) this.scatter(heap, heap.drift.fit(shape));
      else {
        heap = new Heap(edge, shape, sunk, seedOf(edge.key));
        const kept = this.kept.get(edge.key);
        if (kept?.length === heap.drift.high.length) heap.drift.high.set(kept);
        else if (this.lainAlready(edge)) {
          heap.drift.fill(0.7 + 0.3 * chanceOf(seedOf(edge.key) + 5)());
        }
        this.heaps.set(edge.key, heap);
      }
      heap.stands(edge, scroller);
      heap.look = this.looks;
      placed.push({ heap, sheet: this.sheetIn(host, upon) });
    });
    this.heaps.forEach((heap) => {
      if (heap.look !== this.looks) this.lose(heap);
    });
    const origins = placed.map(({ sheet }) => sheet.getBoundingClientRect());
    placed.forEach(({ heap, sheet }, index) => {
      heap.put(sheet, origins[index]);
      heap.draw();
    });
    // Where no snow lies any more nothing of it stays.
    this.sheets.forEach((sheet, host) => {
      if (sheet.hasChildNodes()) return;
      sheet.remove();
      this.sheets.delete(host);
    });
    this.near = Array.from(this.heaps.values()).filter(
      ({ up }) => up > -60 && up < this.view.bottom + 60
    );
    this.dim();
  }

  /** Whether the edge has been there for a while, so that snow lies on it. */
  private lainAlready({ kind, host }: Edge): boolean {
    if (this.options.still) return true;
    if (this.looks === 1) return this.options.since;
    // A message that has just come is still bare.
    if (kind !== 'card' || !host || this.rows.has(host)) return true;
    const rows = host.parentElement?.querySelectorAll('[data-item-id]') ?? [];
    const before = rows[rows.length - 2];
    return rows[rows.length - 1] !== host || !before || !this.rows.has(before);
  }

  /** The edge is gone, or far from the window: its snow falls, or waits for it. */
  private lose(heap: Heap) {
    const { key, element, drift } = heap;
    if (element.isConnected && element.getClientRects().length > 0) {
      this.kept.delete(key);
      this.kept.set(key, drift.high);
      const [first] = this.kept.keys();
      if (this.kept.size > KEPT) this.kept.delete(first);
    } else if (heap.kind !== 'tile') {
      this.scatter(heap, drift.shake(1, this.chance, 16));
    }
    heap.group.remove();
    this.heaps.delete(key);
  }

  /** Has itself told when the message box or what scrolls gets another size. */
  private watch() {
    const wanted = new Set<Element>();
    this.heaps.forEach(({ element, scroller, kind }) => {
      if (!scroller && kind !== 'header') wanted.add(element);
    });
    this.scrollers.forEach(({ element }) => {
      wanted.add(element);
      const content = Array.from(element.children).find(
        (child) => !child.hasAttribute('data-snow')
      );
      if (content && isTimeline(content)) wanted.add(content);
    });
    this.watched.forEach((element) => {
      if (wanted.has(element)) return;
      this.sizes.unobserve(element);
      this.watched.delete(element);
    });
    wanted.forEach((element) => {
      if (this.watched.has(element)) return;
      this.watched.add(element);
      this.sizes.observe(element);
    });
  }

  // --- What happens to snow that lies -----------------------------------------

  /** Turns what came loose into falling powder, from where the heap was. */
  private scatter(heap: Heap, crumbs: Crumb[], vx = 0, vy = 0, lift = 26) {
    const { up: edge, left } = heap;
    if (this.lies || edge < -20 || edge > this.view.bottom + 20) return;
    crumbs.forEach(({ x, up, size }) => {
      this.powder.add(
        left + x,
        edge - up,
        vx + (this.chance() - 0.5) * 50,
        vy - this.chance() * lift,
        size
      );
    });
  }

  /** The message box grew or shrank: its edge takes the snow along, and shakes some of it off. */
  private raise(heap: Heap) {
    const box = heap.element.getBoundingClientRect();
    const by = box.top - heap.top;
    if (Math.abs(by) < 1) return;
    const crumbs = heap.shake(Math.min(0.5, 0.1 + Math.abs(by) / 130), this.chance, 64);
    // Down, it is left in the air; up, it is thrown.
    this.scatter(heap, crumbs, 0, by > 0 ? 20 : Math.max(-150, by * 4), by > 0 ? 60 : 70);
    heap.rises(box);
    const sheet = heap.group.ownerSVGElement;
    if (sheet) heap.put(sheet, sheet.getBoundingClientRect());
  }

  /** A message went out: it stirs the snow on the message box. */
  private sent() {
    const heap = Array.from(this.heaps.values()).find(({ kind }) => kind === 'composer');
    if (!heap || this.lies) return;
    const width = heap.right - heap.left;
    [0.1, 0.3, 0.55].forEach((place, index) => {
      const from = width * place;
      const crumbs = heap.shake(0.3 - index * 0.08, this.chance, 16, from, from + 110);
      crumbs.forEach(({ x, up, size }) => {
        this.powder.add(
          heap.left + x,
          heap.top - up,
          (this.chance() - 0.4) * 110,
          -70 - this.chance() * 130 + index * 25,
          size
        );
      });
    });
    this.pushes.push({ x: heap.left + width * 0.3, y: heap.top - 10, reach: 260, vx: 0, vy: -95 });
  }

  private scrolled(scroller: Scroller, now: number) {
    const by = scroller.read();
    if (Math.abs(by) < 1 || this.lies) return;
    const since = (now - (this.last ?? now)) / 1000;
    const speed = by / Math.max(0.008, Math.min(0.1, since + 0.008));
    // The messages take some of the air along.
    this.pushes.push({
      x: this.view.right / 2,
      y: this.view.bottom / 2,
      reach: this.view.right,
      vx: 0,
      vy: Math.max(-16, Math.min(16, -speed * 0.012)),
    });
    if (Math.abs(speed) < 700) return;
    const share = Math.min(0.09, (Math.abs(speed) - 700) / 60_000);
    const vy = Math.max(-160, Math.min(160, -speed * 0.12));
    this.near.forEach((heap) => {
      if (heap.scroller !== scroller || !heap.stirs(now, 60)) return;
      this.scatter(heap, heap.shake(share, this.chance, 4), 0, vy, 20);
    });
  }

  /** A quick pointer close to a heap takes some of it along. */
  private stir(now: number) {
    const { pointer } = this;
    if (!pointer || now - pointer.at > 90) return;
    const speed = Math.hypot(pointer.vx, pointer.vy);
    if (speed < 120) return;
    this.stirredAt = now;
    this.pushes.push({
      x: pointer.x,
      y: pointer.y,
      reach: 130,
      vx: Math.max(-60, Math.min(60, pointer.vx * 0.03)),
      vy: Math.max(-60, Math.min(60, pointer.vy * 0.03)),
    });
    if (speed < 650) return;
    const vx = Math.max(-190, Math.min(190, pointer.vx * 0.12));
    this.near.forEach((heap) => {
      const above = heap.up - pointer.y;
      const x = pointer.x - heap.left;
      if (above < -14 || above > 34 || x < -20 || x > heap.right - heap.left + 20) return;
      if (!heap.stirs(now, 90)) return;
      this.scatter(heap, heap.shake(0.3, this.chance, 7, x - 26, x + 26), vx, -50, 70);
    });
  }

  // --- Ground ------------------------------------------------------------------

  takes(x: number, above: number, y: number, size: number): boolean {
    for (let index = 0; index < this.near.length; index += 1) {
      const heap = this.near[index];
      if (x > heap.left && x < heap.right) {
        const surface = heap.up - heap.drift.at(x - heap.left);
        const crumb = size < 0;
        if (
          above <= surface &&
          y >= surface &&
          (crumb || this.chance() < KINDS[heap.kind].catches)
        ) {
          heap.land(x, crumb ? -size * 0.92 : Math.min(26, size * size * 4) * this.first);
          return true;
        }
      }
    }
    return false;
  }

  quiet(x: number, y: number): boolean {
    if (this.words?.at(x, y)) return true;
    // Asked for every flake.
    for (let index = 0; index < this.saying.length; index += 1) {
      if (this.saying[index].says(x, y)) return true;
    }
    return false;
  }

  /** The snow on the message box gives way to words that scroll by behind it. */
  private dim() {
    this.near.forEach((heap) => {
      if (heap.kind !== 'composer') return;
      const { left, right, top, drift } = heap;
      let under = false;
      this.scrollers.forEach(({ words, by }) => {
        under ||= words.boxes.some((box) => {
          if (box.right < left || box.left > right || box.top - by > top) return false;
          const middle = (Math.max(left, box.left) + Math.min(right, box.right)) / 2;
          return box.bottom - by > top - drift.at(middle - left) - 1;
        });
      });
      heap.dim(under);
    });
  }

  // --- Time ----------------------------------------------------------------------

  /** Whether anybody can see it now, and nothing else needs the machine. */
  private wanted(now: number): boolean {
    if (document.visibilityState === 'hidden' || this.taken) return false;
    return now - this.usedAt < (document.hasFocus() ? IDLE_MS : AWAY_MS);
  }

  /** Whether snow lies and none falls. */
  private get lies(): boolean {
    return this.options.still || this.pace.share === 0;
  }

  private run() {
    if (this.runs || this.options.still) return;
    const now = performance.now();
    if (!this.melting && !this.wanted(now)) return;
    this.pace.again(now);
    if (this.lies && !this.melting && this.strength <= LEAST_SEEN) return;
    // Where they are is measured while they are there.
    if (!this.lies && this.panes.show(true)) this.soon(0);
    this.last = undefined;
    this.frame = window.requestAnimationFrame(this.tick);
  }

  /** Whether it holds still while something scrolls: this machine has nothing to spare for both. */
  private get yields(): boolean {
    return this.pace.lowered || performance.now() - this.strainedAt < STRAINED_FOR_MS;
  }

  private get air(): Air {
    if (this.powder.count > 0) return 'wild';
    const stirred = performance.now() - this.stirredAt < STIRRED_FOR_MS;
    return stirred || this.weather.blows ? 'windy' : 'calm';
  }

  private get runs(): boolean {
    return this.frame !== undefined || this.sleep !== undefined;
  }

  private halt() {
    if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
    window.clearTimeout(this.sleep);
    this.frame = undefined;
    this.sleep = undefined;
  }

  /** Asks for the next frame, `every` after this one. */
  private next(every: number) {
    const ask = () => {
      this.sleep = undefined;
      this.frame = window.requestAnimationFrame(this.tick);
    };
    if (every < 20) {
      ask();
      return;
    }
    // It sleeps through the frames of the screen that it leaves out, and wakes
    // up shortly before its own.
    const now = performance.now();
    this.sleep = window.setTimeout(ask, Math.max(0, (this.last ?? now) + every - now - 4));
  }

  private readonly tick = (now: number) => this.safely(() => this.drawFrame(now));

  private drawFrame(now: number) {
    this.frame = undefined;
    const every = this.pace.every(this.air);
    const since = this.last === undefined ? every : now - this.last;
    if (since < every * 0.75) {
      this.frame = window.requestAnimationFrame(this.tick);
      return;
    }
    const began = performance.now();
    if (this.scrolls && this.yields) {
      this.last = undefined;
      this.next(RESTS_MS);
      return;
    }
    const moved = this.moved.size > 0;
    this.last = now;
    const go = this.step(Math.min(0.08, since / 1000), began);
    if (!this.options.steady) {
      if (this.pace.note(performance.now() - began, since, every, moved)) this.soon(0);
      this.frames += 1;
      if (moved || this.frames % 6 === 0) this.timed = began;
    }
    if (moved || this.timed !== undefined) this.after.port2.postMessage(0);
    if (go) this.next(every);
    else if (this.lies) this.panes.show(false);
  }

  /** A fault ends the snow, once and for all, and nothing else. */
  private safely(run: () => void) {
    try {
      run();
    } catch (error) {
      this.options.onFault();
      throw error;
    }
  }

  private step(seconds: number, now: number): boolean {
    const { fall, powder, weather, melting } = this;
    this.first = Math.max(1, this.first - (this.first * seconds) / 14);
    const falls = !melting && this.pace.share > 0 && this.wanted(now);
    const quick = melting ? 0.7 : 1.6;
    this.strength += ((falls ? 1 : 0) - this.strength) * Math.min(1, seconds * quick);
    const count = falls ? fall.wanted(this.pace.share) : 0;
    const missing = count - fall.count;
    // It begins like snow does, not all at once.
    let more = missing > 0 ? Math.max(missing / 6, 12) * seconds + this.chance() : 0;
    for (; more >= 1; more -= 1) fall.add();
    weather.step(seconds, this.view.right);
    this.stir(now);
    fall.step(seconds, weather, this.pushes, falls || melting ? count : fall.count, this);
    this.pushes = [];
    powder.step(seconds, weather, this.view.bottom, this);
    this.settled += seconds;
    if (this.settled >= (powder.count > 0 || melting ? 0.1 : 0.2)) {
      this.settle(this.settled);
      this.settled = 0;
    }
    this.paint();
    if (melting) {
      melting.left -= seconds;
      if (melting.left <= 0) {
        melting.then();
        return false;
      }
    }
    return falls || !!melting || this.strength > LEAST_SEEN || powder.count > 0;
  }

  private settle(seconds: number) {
    const melt = this.melting ? 1.8 / MELT_S : 0;
    this.near.forEach((heap) => {
      const blows = this.weather.gustAt((heap.left + heap.right) / 2);
      if (Math.abs(blows) > 0.35 && !melt) {
        const share = (Math.abs(blows) - 0.35) * 0.25 * seconds;
        this.scatter(heap, heap.shake(share, this.chance, 2), blows * 130, -30, 40);
      }
      heap.settle(seconds, melt);
      heap.draw();
    });
    this.dim();
  }

  private paint() {
    if (this.flakes?.scale !== this.panes.scale) {
      this.flakes = new Flakes(isLight(), this.panes.scale);
    }
    this.panes.paint(this.flakes, this.fall, this.powder, this.strength);
  }

  // --- Its end ---------------------------------------------------------------------

  /** Runs on a battery now, or no longer. */
  spare(on: boolean) {
    this.pace.spare(on);
    this.soon(0);
  }

  /** Lets the snow finish: what is in the air falls on, what lies melts. */
  melt(then: () => void) {
    if (this.options.still || document.visibilityState === 'hidden') {
      then();
      return;
    }
    this.melting = { left: MELT_S, then };
    this.heaps.forEach(({ drift }) => drift.jolt());
    this.run();
  }

  /** It is wanted again before it was gone. */
  stay() {
    this.melting = undefined;
    this.run();
  }

  /** Takes everything of it away. */
  end() {
    this.halt();
    if (typeof this.lookAt === 'number') window.clearTimeout(this.lookAt);
    window.clearTimeout(this.rests);
    this.undo.forEach((undo) => undo());
    this.panes.end();
    this.sheets.forEach((sheet) => sheet.remove());
    MARKS.forEach((mark) => {
      document.querySelectorAll(`[${mark}]`).forEach((element) => element.removeAttribute(mark));
    });
  }

  /** For the suites: what there is now. */
  count() {
    const heaps: Partial<Record<Kind, number>> = {};
    this.heaps.forEach(({ kind }) => {
      heaps[kind] = (heaps[kind] ?? 0) + 1;
    });
    return {
      flakes: this.fall.count,
      crumbs: this.powder.count,
      heaps,
      running: this.runs,
      share: this.pace.share,
      looks: this.looks,
      cost: this.cost,
    };
  }
}
