/**
 * What someone who pastes now gets, by the keyboard and in any browser: only
 * Chromium lets a test read the clipboard itself.
 */
export const pasted = async (page) => {
  const field = await page.evaluateHandle(() =>
    document.body.appendChild(document.createElement('textarea'))
  );
  await field.focus();
  await page.keyboard.press('ControlOrMeta+V');
  const text = await field.inputValue();
  await field.evaluate((element) => element.remove());
  return text;
};
