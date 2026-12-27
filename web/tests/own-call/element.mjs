// Element Web's unmodified release as the other side, worked as a user works
// it: by what its page shows.

const PATIENCE = { timeout: 60_000 * Number(process.env.SLOW ?? 1) };
const LEAVE = /^(End call|Leave|Hang up)/;

export class ElementPeer {
  constructor(page, { url }) {
    this.page = page;
    this.url = url;
  }

  static async prepare() {}

  async signIn({ user, password }) {
    const { page } = this;
    await page.goto(`${this.url}/#/login`);
    await page.locator('input[name="username"]').fill(user, PATIENCE);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('input[type="submit"], button[type="submit"]').first().click();
    await page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  }

  async open(room) {
    this.room = room;
    await this.page.goto(`${this.url}/#/room/${room}`);
    await this.page.getByRole('button', { name: 'Room info' }).first().waitFor(PATIENCE);
  }

  /**
   * Joins; when the press for it was that takes one into the call. The first
   * one there goes through a lobby, whoever comes later does not.
   */
  async join() {
    const { page } = this;
    const frame = page.frameLocator('iframe');
    const lobby = frame.getByRole('button', { name: /^(Join call|Join)$/ }).first();
    // It says so and waits for this where it could not connect.
    const failed = frame.getByRole('button', { name: 'Close', exact: true }).first();
    if (await failed.isVisible().catch(() => false)) await failed.click(PATIENCE);
    let at = Date.now();
    if (!(await lobby.isVisible().catch(() => false))) {
      // The header's button for a call that runs is known by its text only.
      const start = page
        .getByRole('button', { name: /^(Video call|Join|Join call)$/ })
        .or(page.getByText('Join', { exact: true }))
        .first();
      await start.waitFor(PATIENCE);
      at = Date.now();
      await start.click(PATIENCE);
    }
    await lobby
      .or(frame.getByRole('button', { name: LEAVE }).first())
      .first()
      .waitFor(PATIENCE);
    if (await lobby.isVisible()) {
      at = Date.now();
      await lobby.click(PATIENCE);
    }
    return at;
  }

  /** Whether it is out of the call again without having been told to leave. */
  async gaveUp() {
    const leave = this.page.frameLocator('iframe').getByRole('button', { name: LEAVE });
    return (await leave.count()) === 0;
  }

  async leave() {
    await this.page.mouse.move(600, 400);
    await this.page
      .frameLocator('iframe')
      .getByRole('button', { name: LEAVE })
      .first()
      .click({ ...PATIENCE, force: true });
  }

  /** What Element shows of a call that rings: a notice with Accept and Decline. */
  get ring() {
    return this.page.getByRole('button', { name: 'Decline', exact: true }).first();
  }

  /** Declines it, or takes it with anything else. */
  async answer(how) {
    if (how === 'Decline') {
      await this.ring.click(PATIENCE);
      return;
    }
    await this.page
      .getByRole('button', { name: /^(Accept|Join|Answer)$/ })
      .first()
      .click(PATIENCE);
    await this.goIn();
  }

  /** Through the lobby, if there is one. */
  async goIn() {
    const frame = this.page.frameLocator('iframe');
    const lobby = frame.getByRole('button', { name: /^(Join call|Join)$/ }).first();
    await lobby
      .or(frame.getByRole('button', { name: LEAVE }).first())
      .first()
      .waitFor(PATIENCE);
    if (await lobby.isVisible()) await lobby.click(PATIENCE);
  }

  /** How many others the call shows. */
  async others() {
    const tiles = this.page.frameLocator('iframe').locator('[data-testid="videoTile"]');
    return Math.max(0, (await tiles.count()) - 1);
  }
}
