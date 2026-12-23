import { Chance } from './chance';
import { Crumb, Drift, Shape } from './drift';
import { Edge, Kind } from './edges';
import { outlineOf } from './outline';
import { Scroller } from './scroller';
import * as css from './Snowfall.css';

const SVG = 'http://www.w3.org/2000/svg';

export const make = <Name extends keyof SVGElementTagNameMap>(name: Name, className: string) => {
  const element = document.createElementNS(SVG, name) as SVGElementTagNameMap[Name];
  element.setAttribute('class', className);
  return element;
};

/** The snow on one edge of the app, and the paths it is drawn with. */
export class Heap {
  readonly key: string;

  readonly kind: Kind;

  readonly drift: Drift;

  readonly group = make('g', css.Heap);

  element: HTMLElement;

  left = 0;

  right = 0;

  /** Where its edge was in the window when it was measured. */
  top = 0;

  scroller?: Scroller;

  /** The look at the window that found it last. */
  look = 0;

  private readonly back = make('path', css.Back);

  private readonly front = make('path', css.Front);

  private readonly seed: number;

  private readonly sunk: number;

  private drawn = -1;

  private atRest = false;

  private stirred = -Infinity;

  constructor(edge: Edge, shape: Shape, sunk: number, seed: number) {
    this.key = edge.key;
    this.kind = edge.kind;
    this.element = edge.element;
    this.drift = new Drift(shape, seed);
    this.sunk = sunk;
    this.seed = seed;
    this.group.append(this.back, this.front);
  }

  /** Where its edge is in the window now. */
  get up(): number {
    return this.scroller ? this.top - this.scroller.by : this.top;
  }

  /** It was found and measured again. */
  stands({ element, left, right, top }: Omit<Edge, 'key'>, scroller: Scroller | undefined) {
    this.element = element;
    this.left = left;
    this.right = right;
    this.top = top;
    this.scroller = scroller;
  }

  /** Its box alone moved. */
  rises({ left, right, top }: { left: number; right: number; top: number }) {
    this.left = left;
    this.right = right;
    this.top = top;
    this.drift.jolt();
    this.atRest = false;
  }

  /** Puts it where its edge is, in a sheet whose origin is there in the window. */
  put(sheet: SVGSVGElement, origin: { left: number; top: number }) {
    if (this.group.parentNode !== sheet) sheet.append(this.group);
    const x = Math.round((this.left - origin.left) * 100) / 100;
    const y = Math.round((this.top - origin.top) * 100) / 100;
    this.group.setAttribute('transform', `translate(${x} ${y})`);
  }

  /** Shakes some of it loose, but not again within `rest` milliseconds. */
  shake(share: number, chance: Chance, most: number, from?: number, to?: number): Crumb[] {
    this.atRest = false;
    return this.drift.shake(share, chance, most, from, to);
  }

  /** Whether it may be stirred: one movement does not empty it. */
  stirs(now: number, rest: number): boolean {
    if (now - this.stirred < rest) return false;
    this.stirred = now;
    return true;
  }

  land(x: number, size: number) {
    this.drift.land(x - this.left, size);
    this.atRest = false;
  }

  settle(seconds: number, melt: number) {
    if (this.atRest && !melt) return;
    this.atRest = this.drift.settle(seconds, melt);
  }

  dim(on: boolean) {
    this.group.toggleAttribute('data-dim', on);
  }

  draw() {
    if (this.drawn === this.drift.version) return;
    this.drawn = this.drift.version;
    const { back, front } = outlineOf(this.drift, this.sunk, this.seed);
    this.back.setAttribute('d', back);
    this.front.setAttribute('d', front);
  }
}
