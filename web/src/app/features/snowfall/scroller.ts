import { Words } from './edges';
import { Box } from './panels';

/** What scrolls: how far it has since what is in it was measured. */
export class Scroller {
  readonly element: HTMLElement;

  /** Where words stood in it then. */
  readonly words: Words;

  /** How far it has scrolled since, in pixels. */
  by = 0;

  private readonly from: number;

  private readonly box: Box;

  constructor(element: HTMLElement, words: Words) {
    this.element = element;
    this.words = words;
    this.from = element.scrollTop;
    this.box = element.getBoundingClientRect();
  }

  /** Reads how far it is scrolled, and tells by how much it moved since the last time. */
  read(): number {
    const before = this.by;
    this.by = this.element.scrollTop - this.from;
    return this.by - before;
  }

  /** Whether it shows words at this place of the window now, or right beside it. */
  says(x: number, y: number): boolean {
    const { left, top, right, bottom } = this.box;
    return x > left && x < right && y > top && y < bottom && this.words.at(x, y + this.by);
  }
}
