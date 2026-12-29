/**
 * What someone who pastes now gets, by the keyboard and in any browser: only
 * Chromium lets a test read the clipboard itself. The pages of a browser share
 * one clipboard, and in Chromium a paste is empty when another page copies at
 * that moment: an empty one is tried again.
 */
export const pasted = async (page) => {
  const field = await page.evaluateHandle(() =>
    document.body.appendChild(document.createElement('textarea'))
  );
  let text = '';
  for (let tries = 0; text === '' && tries < 10; tries += 1) {
    if (tries > 0) await page.waitForTimeout(100);
    await field.focus();
    await page.keyboard.press('ControlOrMeta+V');
    text = await field.inputValue();
  }
  await field.evaluate((element) => element.remove());
  return text;
};
