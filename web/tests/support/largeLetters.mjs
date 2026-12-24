/**
 * Makes all letters twice as large, or as large as said, and tells of these
 * names those of which next to nothing is left: a name cut after some letters
 * is still one.
 */
export const lostNames = async (area, names, percent = 200) => {
  await area.page().evaluate(async (size) => {
    document.documentElement.style.fontSize = `${size}%`;
    for (let frames = 0; frames < 3; frames += 1) await new Promise(requestAnimationFrame);
  }, percent);
  return area.locator(names).evaluateAll((all) =>
    all
      .filter((one) => one.checkVisibility({ contentVisibilityAuto: true }))
      .filter((one) => {
        const letter = parseFloat(getComputedStyle(one).fontSize);
        return one.getBoundingClientRect().width < Math.min(one.scrollWidth, 3 * letter);
      })
      .map((one) => one.textContent)
  );
};

/** What reaches past the right edge of the area, by its name or words. */
export const pastEdge = (area, parts) =>
  area.locator(parts).evaluateAll((all) =>
    all
      .filter((one) => one.checkVisibility({ contentVisibilityAuto: true }))
      .filter((one) => one.getBoundingClientRect().right > window.innerWidth)
      .map((one) => one.getAttribute('aria-label') || one.textContent)
  );
