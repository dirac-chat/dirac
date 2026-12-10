/**
 * Signs a further account in with Add Account, from the rail's tile, over
 * the open account's page; the new account opens at its Home.
 *
 * @param {import('playwright-core').Page} page
 * @param {{ user: string, password: string }} account
 * @param {{ timeout: number }} patience
 */
export const addAccount = async (page, { user, password }, patience = { timeout: 60_000 }) => {
  await page.getByTestId('add-account-tab').click(patience);
  const dialog = page.getByTestId('add-account');
  await dialog.locator('input[name="usernameInput"]').waitFor(patience);
  await dialog.locator('input[name="usernameInput"]').fill(user);
  await dialog.locator('input[name="passwordInput"]').fill(password);
  await dialog.getByRole('button', { name: 'Login', exact: true }).click();
  await dialog.waitFor({ state: 'detached', ...patience });
  // The dialog closes a moment before the new account shows: a click on the
  // rail meanwhile is undone when it does.
  await page.waitForFunction(
    (localpart) => document.documentElement.dataset.account?.startsWith(`@${localpart}:`),
    user,
    patience,
  );
};

/**
 * Opens another signed-in account at its Home, from its picture on the rail.
 *
 * @param {import('playwright-core').Page} page
 * @param {string} userId
 * @param {{ timeout: number }} patience
 */
export const openAccount = async (page, userId, patience = { timeout: 60_000 }) => {
  await page
    .locator(`[data-testid="account-group"][data-account="${userId}"]`)
    .getByTestId('account-home')
    .click(patience);
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    userId,
    patience,
  );
};
