/**
 * Buttons with words that stand side by side and differ by more than their
 * color, on the page and in what is open over it.
 */
export const unevenButtons = (page) =>
  page.evaluate(() => {
    const form = (button) => {
      const { height } = button.getBoundingClientRect();
      const words = [...button.querySelectorAll('*')].find((one) =>
        [...one.childNodes].some((node) => node.nodeType === 3 && node.data.trim())
      );
      const text = getComputedStyle(words ?? button);
      const { borderTopLeftRadius: corner } = getComputedStyle(button);
      return `${Math.round(height * 10) / 10}px high, ${corner} corner, ${text.fontSize} text`;
    };
    const isPlain = (one) =>
      one.tagName === 'BUTTON' && !one.hasAttribute('role') && one.innerText.trim();
    return [...new Set([...document.querySelectorAll('button')].map((one) => one.parentElement))]
      .flatMap((parent) => {
        const lines = new Map();
        [...parent.children].filter(isPlain).forEach((one) => {
          const { top, height } = one.getBoundingClientRect();
          const line = Math.round((top + height / 2) / 4);
          lines.set(line, [...(lines.get(line) ?? []), one]);
        });
        return [...lines.values()];
      })
      .filter((buttons) => new Set(buttons.map(form)).size > 1)
      .map((buttons) => buttons.map((one) => `${one.innerText.trim()}: ${form(one)}`));
  });
