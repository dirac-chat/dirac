// What a part of the page paints: its words, icons and boxes, with their places
// and colors, however it is built.

/**
 * What the elements found by `selector` within `root` paint, each one by itself:
 * places are from the upper left corner of the element. What is set in the
 * system's own fixed-width font is `system`: the app brings no such font.
 * @param {import('playwright-core').Locator} root
 * @param {string} selector
 */
export const paintOf = (root, selector) =>
  root.locator(selector).evaluateAll((all) =>
    all.map((part) => {
      const from = part.getBoundingClientRect();
      const px = (value) => Math.round(value * 10) / 10;
      const place = (box) => [
        px(box.left - from.left),
        px(box.top - from.top),
        px(box.width),
        px(box.height),
      ];
      const clear = (color) => color === 'transparent' || /, 0\)$/.test(color);
      /** @type {{ what: string, at: number[], look: string, system?: boolean }[]} */
      const painted = [];
      const walk = (element, faded) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        // One that only holds others has no box of its own.
        const none = style.display !== 'contents' && (box.width === 0 || box.height === 0);
        if (style.visibility === 'hidden' || none) return;
        const system = style.fontFamily === 'monospace' ? { system: true } : {};
        const opacity = faded * Number(style.opacity);
        const fade = opacity === 1 ? '' : ` at ${Math.round(opacity * 100)}%`;
        if (element.tagName === 'svg') {
          painted.push({ what: 'icon', at: place(box), look: style.color + fade });
          return;
        }
        const edges = ['Top', 'Right', 'Bottom', 'Left']
          .map((side) => {
            const width = parseFloat(style[`border${side}Width`]);
            const color = style[`border${side}Color`];
            return width === 0 || clear(color) || style[`border${side}Style`] === 'none'
              ? '-'
              : `${width} ${color}`;
          })
          .join(' | ');
        const filled = !clear(style.backgroundColor);
        if (filled || edges !== '- | - | - | -') {
          const edge = new Set(edges.split(' | ')).size === 1 ? edges.split(' | ')[0] : edges;
          painted.push({
            what: 'box',
            at: place(box),
            look: `${filled ? style.backgroundColor : 'clear'}, edge ${edge}, corners ${
              style.borderTopLeftRadius
            }${fade}`,
            ...system,
          });
        }
        element.childNodes.forEach((child) => {
          if (child.nodeType === Node.ELEMENT_NODE) walk(child, opacity);
          const words = child.nodeType === Node.TEXT_NODE ? child.nodeValue?.trim() : '';
          if (!words) return;
          const range = document.createRange();
          range.selectNodeContents(child);
          let struck = '';
          for (let up = element; up && up !== part.parentElement; up = up.parentElement)
            if (getComputedStyle(up).textDecorationLine.includes('line-through'))
              struck = ' struck';
          painted.push({
            what: words,
            at: place(range.getBoundingClientRect()),
            look: `${style.color}, ${style.fontSize} ${style.fontWeight}${struck}${fade}`,
            ...system,
          });
        });
      };
      walk(part, 1);
      return painted;
    })
  );
