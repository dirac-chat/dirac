/** The least distance between a line and anything beside it (`styles/listMeasure.ts`). */
const TO_LINE = 12;

/**
 * What stands nearer than that to one of the page's lines: buttons, pictures
 * and words within `root`, each with the distance.
 */
export const tooNearLines = (root) =>
  root.evaluate((page, least) => {
    const lines = [];
    page.querySelectorAll('*').forEach((element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      // A line goes from one side of the page to the other.
      if (box.height === 0 || box.width < page.clientWidth / 2) return;
      if (style.borderTopWidth === '1px' && style.borderTopStyle === 'solid') lines.push(box.top);
      if (style.borderBottomWidth === '1px' && style.borderBottomStyle === 'solid') {
        lines.push(box.bottom - 1);
      }
    });
    const things = [];
    const add = (name, box) => {
      if (box.width > 1 && box.height > 1) things.push({ name, top: box.top, bottom: box.bottom });
    };
    page.querySelectorAll('button, img, svg, input').forEach((element) => {
      // The arrow of a heading that folds makes all of the heading a button.
      if (element.hasAttribute('aria-expanded') && element.closest('h2')) return;
      add(element.textContent || element.tagName, element.getBoundingClientRect());
    });
    const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeValue.trim()) {
        const range = document.createRange();
        range.selectNode(node);
        // The letters, without the space their font leaves above and below.
        const { top, bottom, width } = range.getBoundingClientRect();
        const size = parseFloat(getComputedStyle(node.parentElement).fontSize);
        const free = Math.max(0, (bottom - top - size) / 2);
        add(node.nodeValue, { top: top + free, bottom: bottom - free, width, height: size });
      }
    }
    return things.flatMap(({ name, top, bottom }) =>
      lines
        .map((line) => (line < (top + bottom) / 2 ? top - line - 1 : line - bottom))
        .filter((distance) => distance < least - 0.5)
        .map((distance) => `${name}: ${Math.round(distance * 10) / 10} px`)
    );
  }, TO_LINE);
