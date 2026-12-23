/**
 * The controls that look the same with the keyboard's focus as without it: a
 * mark may be on the control, in it or around it. Text fields have their caret
 * and are left out.
 */
export const unseenFocus = async (page) => {
  // The focus counts as the keyboard's from here on.
  await page.keyboard.press('Tab');
  return page.evaluate(() => {
    const still = document.createElement('style');
    still.textContent = '*, *::before, *::after { transition: none !important; }';
    document.head.append(still);
    const drawn = (element, part) => {
      const s = getComputedStyle(element, part);
      const outline = s.outlineStyle === 'none' ? '' : `${s.outlineWidth} ${s.outlineColor}`;
      return [outline, s.boxShadow, s.backgroundColor, s.borderColor, s.opacity].join(';');
    };
    const look = (control) => {
      const around = [];
      for (let one = control.parentElement; one && around.length < 3; one = one.parentElement) {
        around.push(one);
      }
      return [control, ...control.querySelectorAll('*'), ...around]
        .flatMap((one) => [drawn(one), drawn(one, '::before'), drawn(one, '::after')])
        .join('\n');
    };
    const controls = [
      ...document.querySelectorAll('button, a[href], input, [tabindex="0"]'),
    ].filter(
      (one) =>
        one instanceof HTMLElement &&
        one.matches(':not(:disabled, [inert] *, input:not([type=checkbox], [type=radio]))') &&
        one.checkVisibility()
    );
    const same = controls.filter((control) => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement) focused.blur();
      const before = look(control);
      /** @type {HTMLElement} */ (control).focus({ preventScroll: true, focusVisible: true });
      return document.activeElement === control && look(control) === before;
    });
    still.remove();
    return same.map((one) => one.getAttribute('aria-label') ?? one.textContent);
  });
};
