import { Fall } from './fall';
import { Flakes } from './paint';
import { Box } from './panels';
import { Powder } from './powder';
import * as css from './Snowfall.css';

/** The most pixels all of them have together, on however large a screen. */
const MOST_PIXELS = 4_000_000;

type Pane = {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  box: Box;
};

const wide = ({ left, right }: Box) => right - left;
const high = ({ top, bottom }: Box) => bottom - top;

/** The canvases the falling snow is seen through: one in each panel, over the panel's color. */
export class Panes {
  private all: Pane[] = [];

  /** How many of their pixels make one of the page's. */
  scale = 1;

  private hidden = false;

  /**
   * Gives each of these panels its canvas, and takes away those of panels that
   * are gone. Tells whether one is empty now: a new one, or of another size.
   */
  put(panels: { host: HTMLElement; box: Box }[], asked: number): boolean {
    let empty = false;
    const area = panels.reduce((sum, { box }) => sum + wide(box) * high(box), 1);
    this.scale = Math.min(asked, Math.sqrt(MOST_PIXELS / area));
    const before = this.all;
    this.all = panels.map(({ host, box }) => {
      const known = before.find((pane) => pane.host === host && pane.canvas.isConnected);
      const canvas = known?.canvas ?? document.createElement('canvas');
      if (!known) {
        canvas.className = css.Canvas;
        canvas.dataset.snow = 'fall';
        canvas.setAttribute('aria-hidden', 'true');
        host.prepend(canvas);
      }
      const width = Math.round(wide(box) * this.scale);
      const height = Math.round(high(box) * this.scale);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        empty = true;
      }
      canvas.style.width = `${wide(box)}px`;
      canvas.style.height = `${high(box)}px`;
      canvas.hidden = this.hidden;
      return { host, canvas, ctx: known?.ctx ?? canvas.getContext('2d'), box };
    });
    before.forEach(({ canvas }) => {
      if (!this.all.some((pane) => pane.canvas === canvas)) canvas.remove();
    });
    if (this.hidden) return false;
    // Where a panel's own origin is only shows in where its canvas came to lie.
    const places = this.all.map(({ canvas }) => canvas.getBoundingClientRect());
    this.all.forEach(({ canvas: { style }, box }, index) => {
      const x = box.left - places[index].left;
      const y = box.top - places[index].top;
      if (Math.abs(x) < 0.05 && Math.abs(y) < 0.05) return;
      style.setProperty('left', `${(parseFloat(style.left) || 0) + x}px`);
      style.setProperty('top', `${(parseFloat(style.top) || 0) + y}px`);
    });
    return empty;
  }

  /** While nothing falls the browser need not carry them along. Tells whether that changed. */
  show(on: boolean): boolean {
    if (this.hidden !== on) return false;
    this.hidden = !on;
    this.all.forEach(({ canvas }) => canvas.toggleAttribute('hidden', !on));
    return true;
  }

  paint(flakes: Flakes, fall: Fall, powder: Powder, strength: number) {
    this.all.forEach(({ ctx, box }) => {
      if (ctx) flakes.draw(ctx, box, fall, powder, strength);
    });
  }

  end() {
    this.all.forEach(({ canvas }) => canvas.remove());
    this.all = [];
  }
}
