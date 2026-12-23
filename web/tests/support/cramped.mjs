/**
 * What is wrong with the layout of the page on the screen now, as short
 * descriptions: text squeezed into a narrow column, a word broken across
 * lines, something reaching past the screen's edge, overlapping controls.
 */
export const crampedOn = (page) =>
  page.evaluate(() => {
    const width = window.innerWidth;
    const problems = [];
    const label = (element) => {
      const text = (element.innerText || element.getAttribute('aria-label') || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      return `${element.tagName.toLowerCase()} "${text}"`;
    };
    const visible = (element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const all = [...document.body.querySelectorAll('*')].filter((element) => {
      const rect = element.getBoundingClientRect();
      // A panel slid off the screen (the menu behind a page) is not shown.
      return rect.width > 0 && rect.height > 0 && rect.right > 1 && rect.left < width - 1;
    });
    const clipped = (element) => {
      for (let up = element.parentElement; up; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX !== 'visible' || style.textOverflow === 'ellipsis') return true;
      }
      return false;
    };
    // Whether the element is what shows at its place on the screen, not
    // something under it.
    const shown = (element, rect) => {
      const x = (Math.max(rect.left, 0) + Math.min(rect.right, width)) / 2;
      const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, window.innerHeight)) / 2;
      const top = document.elementFromPoint(x, y);
      return !!top && (element === top || element.contains(top) || top.contains(element));
    };
    // A picture behind something, and a name that ends in dots, are cut by a
    // box that is on the screen itself.
    const cutOnPurpose = (element) => {
      for (let up = element.parentElement; up; up = up.parentElement) {
        const { overflowX, textOverflow } = getComputedStyle(up);
        const { left, right } = up.getBoundingClientRect();
        const cuts = overflowX === 'hidden' || overflowX === 'clip';
        if (cuts && left >= -1 && right <= width + 1) {
          return element instanceof HTMLImageElement || textOverflow === 'ellipsis';
        }
      }
      return false;
    };
    // Past the edge of the screen.
    all.forEach((element) => {
      if (element instanceof SVGElement && !(element instanceof SVGSVGElement)) return;
      if (!visible(element)) return;
      const rect = element.getBoundingClientRect();
      if (rect.right <= width + 1 && rect.left >= -1) return;
      if ([...element.children].some((c) => c.getBoundingClientRect().right > width + 1)) return;
      if (!shown(element, rect) || cutOnPurpose(element)) return;
      problems.push(
        `past the edge (${Math.round(rect.left)}..${Math.round(rect.right)}): ${label(element)}`
      );
    });
    // Squeezed and broken text.
    const seen = new Set();
    const lookAtText = (node) => {
      const element = node.parentElement;
      const text = node.textContent ?? '';
      if (!element || text.trim().length < 4 || seen.has(element)) return;
      if (element.closest('pre, code, textarea, [contenteditable="true"]')) return;
      if (!visible(element)) return;
      // The width of the text's column, not of an inline piece of it.
      let block = element;
      while (block.parentElement && getComputedStyle(block).display === 'inline') {
        block = block.parentElement;
      }
      const rect = block.getBoundingClientRect();
      if (rect.width === 0 || rect.right <= 1 || rect.left >= width - 1) return;
      const fontSize = parseFloat(getComputedStyle(element).fontSize);
      const range = document.createRange();
      range.selectNodeContents(node);
      const lineTops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
      // Text in a column under two fifths of the screen, wrapping onto three
      // or more lines, is squeezed by what stands beside it.
      if (
        lineTops.size > 2 &&
        (rect.width < fontSize * 4 || rect.width < width * 0.4) &&
        shown(element, rect)
      ) {
        seen.add(element);
        problems.push(`squeezed to ${Math.round(rect.width)} px: ${label(element)}`);
        return;
      }
      const words = /[A-Za-z][a-z]{3,}/g;
      for (let match = words.exec(text); match; match = words.exec(text)) {
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        // A word of a long name or address may break; a word of the app's own
        // text never should. One that no column of a phone could hold has to.
        const after = text[match.index + match[0].length] ?? ' ';
        const before = text[match.index - 1] ?? ' ';
        const partOfToken =
          (/[^\s]/.test(after) && !/[,.;:!?)]/.test(after)) || /[^\s(]/.test(before);
        if (tops.size > 1 && !partOfToken && match[0].length < 20) {
          seen.add(element);
          problems.push(`word broken: "${match[0]}" in ${label(element)}`);
          return;
        }
      }
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) lookAtText(node);
    // Overlapping controls.
    const controls = all.filter(
      (element) =>
        element.matches(
          'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"]'
        ) &&
        visible(element) &&
        !clipped(element)
    );
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i];
        const b = controls[j];
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (w > 2 && h > 2 && !a.contains(b) && !b.contains(a)) {
          problems.push(`overlap: ${label(a)} and ${label(b)}`);
        }
      }
    }
    return [...new Set(problems)];
  });
