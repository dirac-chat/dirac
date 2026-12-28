// Registration and the password reset of the whole app, to their very end, on
// homeservers the page plays: every step a homeserver asks for (its terms, a
// link by email, a registration token, a CAPTCHA and others on pages of its
// own), alone and one after another, given up and taken up again at each,
// refused, late, and with the history and a reload in the middle.
import assert from 'node:assert/strict';
import { largestGap } from './support/mainView.mjs';
import { BEFORE, PASSWORD, eventually, refusal, signInSuite } from './support/signIn.mjs';

const FERN = '@fern:example.org';
const at = '/register/example.org';
const SECRET = 'long enough';

const TOKEN = 'm.login.registration_token';
const EMAIL = 'm.login.email.identity';
const TERMS = 'm.login.terms';
const CAPTCHA = 'm.login.recaptcha';
const PHONE = 'm.login.msisdn';

const terms = {
  [TERMS]: {
    policies: {
      privacy: {
        version: '1',
        en: { name: 'Privacy Policy', url: 'https://matrix.example.org/privacy' },
      },
      use: { version: '1', en: { name: 'Rules', url: 'https://matrix.example.org/rules' } },
    },
  },
};

/** A homeserver that asks for these stages, and more it says. */
const asks = (flows, more = {}) => ({
  servers: { 'example.org': { flows, params: terms, ...more }, 'other.example': {} },
});

/** Fills in the form's name and passwords, and what else is given, by label. */
const fill = async (view, more = {}) => {
  await view.confirm.waitFor();
  await view.username.fill('fern');
  await view.password.fill(SECRET);
  await view.confirm.fill(SECRET);
  for (const [label, value] of Object.entries(more)) {
    await view.page.getByLabel(label, { exact: true }).fill(value);
  }
};
/**
 * Presses Register. Firefox under Playwright now and then does not hand the
 * page a press that follows the typing at once, only its end: that one is made
 * again. One that the page had is not, whatever came of it.
 */
const register = async (view) => {
  await view.page.evaluate(() => {
    window.pressed = false;
    window.addEventListener('pointerdown', () => (window.pressed = true), true);
  });
  await view.button('Register').click();
  if (await view.page.evaluate(() => window.pressed)) return;
  console.log('The page did not get the press on Register: pressed again');
  await view.button('Register').click();
};
const accept = (view) => view.page.getByLabel("I accept the homeserver's terms").check();

/** The accounts signed in, whatever login is still open. */
const signedIn = async (view) =>
  (await view.play('listed')).filter((one) => !one.startsWith('pending:'));

/** What the form holds now, field by field. */
const formHolds = (view) =>
  view.page.evaluate(() =>
    Array.from(document.querySelectorAll('main form input'))
      .filter((one) => one instanceof HTMLInputElement)
      .map((one) => (one.type === 'checkbox' ? one.checked : one.value))
  );

/** The step shown over the form: what it asks, and which it is. */
const step = (view) => view.page.getByTestId('register-stage');
const asksFor = async (view, words, which) => {
  await step(view).getByText(words).waitFor();
  await view.over.getByText(which, { exact: true }).waitFor();
};
const giveUp = (view) => view.button('Exit authentication').click();

/** Goes through a step that the homeserver has a page of its own for. */
const throughItsPage = async (view, stage, button = 'Open the Page') => {
  const [page] = await Promise.all([
    view.context.waitForEvent('page'),
    view.button(button).click(),
  ]);
  await page.waitForURL(new RegExp(`/auth/${stage}/fallback/web`));
  assert.equal(await page.evaluate(() => window.opener), null);
  await page.close();
  await view.play('offer', 'example.org', { donePages: [stage] });
  await view.button('Continue').click();
};

await signInSuite((check) => {
  check('an account is made, and the app opens with it', { at }, async (view) => {
    await fill(view);
    await register(view);
    await view.inside();
    assert.equal(await view.at(), '/home/');
    assert.deepEqual(await view.play('listed'), [FERN]);
    const [asked] = await view.asked('auth.register');
    assert.deepEqual([asked.server, asked.username], ['example.org', 'fern']);
    await view.page.goBack();
    await eventually(() => view.page.url(), BEFORE);
  });

  check(
    'what a link fills in is in the form, and not in the address any more',
    {
      at: '/register/example.org?username=fern&email=fern@example.org&token=seedling',
      start: {
        servers: { 'example.org': { flows: [[TOKEN, EMAIL]] }, 'other.example': {} },
      },
    },
    async (view) => {
      const { page } = view;
      const holds = async () => [
        await view.username.inputValue(),
        await view.email.inputValue(),
        await page.getByLabel('Registration Token', { exact: true }).inputValue(),
      ];
      const given = ['fern', 'fern@example.org', 'seedling'];
      await view.confirm.waitFor();
      await eventually(() => view.at(), at);
      assert.deepEqual(await holds(), given);
      // Looked up again, and after another homeserver, they are still there.
      await view.server.press('Enter');
      await eventually(async () => (await view.asked('auth.discover')).length, 2);
      await eventually(holds, given);
      await view.server.fill('other.example');
      await view.server.press('Enter');
      await eventually(() => view.at(), '/register/other.example');
      await eventually(() => view.username.inputValue(), 'fern');
      await page.goBack();
      await eventually(() => view.at(), at);
      await eventually(holds, given);
      await view.open('/reset-password/example.org?email=robin@example.org');
      await eventually(() => view.email.inputValue(), 'robin@example.org');
      await eventually(() => view.at(), '/reset-password/example.org');
    }
  );

  check(
    'what the form knows goes without asking: a token, an address, the terms',
    { at, start: asks([[TOKEN, EMAIL, TERMS]]) },
    async (view) => {
      await fill(view, { 'Registration Token': ' seedling ', Email: 'fern@example.org' });
      // Not without the terms.
      await register(view);
      assert.deepEqual(await view.asked('auth.register'), []);
      await accept(view);
      await register(view);
      // Only for the link that was mailed.
      await asksFor(view, 'Verification Request Sent', 'Step 2/3');
      await step(view)
        .getByText('Follow the instructions sent to fern@example.org, then select Continue.')
        .waitFor();
      await view.button('Continue').click();
      await step(view).getByText('The link in the email was not opened yet').waitFor();
      await view.play('offer', 'example.org', { linkFollowed: true });
      await view.button('Continue').click();
      await view.inside();
    }
  );

  check(
    'what need not be given is asked for only where it is',
    { at, start: asks([['m.login.dummy'], [TOKEN], [EMAIL]]) },
    async (view) => {
      await view.page.getByLabel('Registration Token (Optional)').waitFor();
      await fill(view);
      await register(view);
      await view.inside();
      assert.deepEqual(await view.play('listed'), [FERN]);
    }
  );

  check(
    'a wrong token is asked for again until it is right',
    { at, start: asks([[TOKEN]]) },
    async (view) => {
      const { page } = view;
      await fill(view, { 'Registration Token': 'weed' });
      await register(view);
      await asksFor(view, 'Unknown registration token', 'Step 1/1');
      const again = step(view).getByRole('textbox');
      await again.fill('weed again');
      await again.press('Enter');
      await eventually(
        async () => (await page.evaluate(() => window.mockBackend.replies())).length,
        2
      );
      await step(view).getByText('Unknown registration token').waitFor();
      assert.equal(await again.inputValue(), 'weed again');
      // Copied with what stands around it.
      await again.fill(' seedling ');
      await again.press('Enter');
      await view.inside();
    }
  );

  for (const [opened, first, then] of [
    ['a wide window', 1280, 700],
    ['a narrow window', 700, 1280],
  ]) {
    check(
      `what is typed in a step stays as the window gets another width: ${opened}`,
      { at, start: asks([[TOKEN]]), screen: { viewport: { width: first, height: 800 } } },
      async (view) => {
        const { page } = view;
        await fill(view, { 'Registration Token': 'weed' });
        await register(view);
        await step(view).getByText('Unknown registration token').waitFor();
        const again = step(view).getByRole('textbox');
        await again.fill('seed');
        await again.evaluate((field) => field.setAttribute('data-same', ''));
        const same = page.locator('[data-same]');
        for (const width of [then, first]) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(400);
          assert.equal(await same.inputValue(), 'seed', `${width} px`);
          assert.equal(await same.evaluate((field) => document.activeElement === field), true);
          const box = await same.boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width);
          await view.button('Exit authentication').waitFor();
          // One that got wide is as high as what is in it.
          if (first < width) assert.ok((await largestGap(same)) < 60, 'no empty space');
        }
        await page.keyboard.type('ling');
        await page.keyboard.press('Enter');
        await view.inside();
      }
    );
  }

  check(
    'an address the homeserver does not take can be corrected in its step',
    { at, start: asks([[EMAIL]], { mailRefused: 'Not from this provider.' }) },
    async (view) => {
      await fill(view, { Email: 'fern@example.org' });
      await register(view);
      await asksFor(view, 'Not from this provider.', 'Step 1/1');
      const again = step(view).getByRole('textbox');
      await eventually(() => view.focused(), 'Email');
      assert.equal(await again.inputValue(), 'fern@example.org');
      await view.play('offer', 'example.org', { mailRefused: undefined, linkFollowed: true });
      await again.fill('fern@elsewhere.example');
      await again.press('Enter');
      await step(view)
        .getByText('Follow the instructions sent to fern@elsewhere.example, then select Continue.')
        .waitFor();
      await view.button('Continue').click();
      await view.inside();
    }
  );

  check(
    'a step that cannot be done here says so, and the form stays',
    { at, start: asks([['org.example.oddity']]) },
    async (view) => {
      await fill(view);
      const before = await formHolds(view);
      await register(view);
      await step(view)
        .getByText(
          'Your homeserver requires a verification step Dirac doesn’t support (org.example.oddity) before it creates your account. Nothing changed.'
        )
        .waitFor();
      await view.button('Close').click();
      await step(view).waitFor({ state: 'detached' });
      assert.deepEqual(await formHolds(view), before);
      assert.deepEqual(await view.alerts(), []);
      await eventually(() => view.button('Register').isEnabled(), true);
    }
  );

  check(
    'on a phone Back gives up the step, and not the form',
    { at, phone: true, start: asks([[TOKEN]]) },
    async (view) => {
      await fill(view, { 'Registration Token': 'weed' });
      const before = await formHolds(view);
      await view.button('Register').tap();
      await step(view).waitFor();
      await view.page.waitForTimeout(500);
      await view.page.goBack();
      await step(view).waitFor({ state: 'detached' });
      assert.equal(await view.at(), at);
      assert.deepEqual(await formHolds(view), before);
    }
  );

  check(
    'terms that lead nowhere safe cannot be accepted',
    {
      at,
      start: asks([[TERMS]], {
        params: {
          [TERMS]: {
            policies: {
              ...terms[TERMS].policies,
              privacy: { version: '1', en: { name: 'Privacy', url: 'javascript:alert(1)' } },
            },
          },
        },
      }),
    },
    async (view) => {
      const said =
        'Your homeserver did not provide a valid link for every required policy. Contact your homeserver administrator.';
      await fill(view);
      await eventually(() => view.alerts(), [said]);
      const links = view.page.locator('main form').getByRole('link');
      assert.deepEqual(await links.allInnerTexts(), ['Rules']);
      assert.equal(await view.page.getByRole('checkbox').count(), 0);
      await register(view);
      await step(view).getByText(said).waitFor();
      assert.deepEqual(await step(view).getByRole('link').allInnerTexts(), ['Rules']);
      assert.equal(await step(view).getByRole('button').count(), 0);
    }
  );

  check(
    'a CAPTCHA and a phone number are done on the homeserver’s pages',
    { at, start: asks([[CAPTCHA, PHONE]]) },
    async (view) => {
      await fill(view);
      await register(view);
      await asksFor(view, 'Your homeserver asks for a CAPTCHA before it creates', 'Step 1/2');
      await throughItsPage(view, CAPTCHA);
      await asksFor(view, 'asks for a code sent to your phone', 'Step 2/2');
      await throughItsPage(view, PHONE);
      await view.inside();
    }
  );

  check(
    'a page closed too early can be opened again',
    { at, start: asks([[CAPTCHA]]) },
    async (view) => {
      await fill(view);
      await register(view);
      const [page] = await Promise.all([
        view.context.waitForEvent('page'),
        view.button('Open the Page').click(),
      ]);
      await page.close();
      await view.button('Continue').click();
      await step(view).getByText('That page is not through yet').waitFor();
      await throughItsPage(view, CAPTCHA, 'Open the Page Again');
      await view.inside();
    }
  );

  const stages = {
    'the token': [TOKEN, 'Registration Token', 'Unknown registration token'],
    'the email': [EMAIL, 'Email', 'Verification Request Sent'],
    'the CAPTCHA': [CAPTCHA, undefined, 'asks for a CAPTCHA'],
  };
  for (const [what, [stage, label, words]] of Object.entries(stages)) {
    check(
      `given up at ${what}, the form is as it was, and goes on from there`,
      { at, start: asks([[stage, TERMS]]) },
      async (view) => {
        const given = label ? { [label]: stage === TOKEN ? 'weed' : 'fern@example.org' } : {};
        await fill(view, given);
        await accept(view);
        const before = await formHolds(view);
        await register(view);
        await step(view).getByText(words).waitFor();
        // By its button, by Escape, and by Back.
        await giveUp(view);
        await step(view).waitFor({ state: 'detached' });
        assert.deepEqual(await formHolds(view), before);
        assert.deepEqual(await view.alerts(), []);
        await eventually(() => view.button('Register').isEnabled(), true);
        await register(view);
        await step(view).getByText(words).waitFor();
        await view.page.keyboard.press('Escape');
        await step(view).waitFor({ state: 'detached' });
        assert.deepEqual(await formHolds(view), before);
        assert.deepEqual(await view.play('listed').then((all) => all.length), 1);
        if (stage === TOKEN) await view.page.getByLabel(label, { exact: true }).fill('seedling');
        await register(view);
        if (stage === EMAIL) {
          await view.play('offer', 'example.org', { linkFollowed: true });
          await view.button('Continue').click();
        }
        if (stage === CAPTCHA) await throughItsPage(view, CAPTCHA);
        await view.inside();
      }
    );
  }

  check(
    'terms the homeserver changed meanwhile are asked for again',
    { at, start: asks([[TOKEN, TERMS]]) },
    async (view) => {
      await fill(view, { 'Registration Token': 'seedling' });
      await accept(view);
      const { policies } = terms[TERMS];
      await view.play('offer', 'example.org', {
        params: {
          [TERMS]: { policies: { ...policies, privacy: { ...policies.privacy, version: '2' } } },
        },
      });
      await register(view);
      await asksFor(view, 'The homeserver asks you to accept its terms.', 'Step 2/2');
      assert.deepEqual(await step(view).getByRole('link').allInnerTexts(), [
        'Privacy Policy',
        'Rules',
      ]);
      await view.button('Accept').click();
      await view.inside();
    }
  );

  check('what a registration is refused for is said beside its field', { at }, async (view) => {
    const cases = [
      [refusal('M_USER_IN_USE', 400, 'Taken'), 'This username is already taken.'],
      [refusal('M_INVALID_USERNAME', 400, 'Bad'), 'This username contains invalid characters.'],
      [refusal('M_EXCLUSIVE', 400, 'Reserved'), 'This username is reserved.'],
      [refusal('M_WEAK_PASSWORD', 400, 'Add a digit.'), 'Add a digit.'],
      [refusal('M_PASSWORD_TOO_SHORT', 400, 'Eight at least.'), 'Eight at least.'],
      [
        refusal('M_LIMIT_EXCEEDED', 429, 'Slow down', { retryAfterMs: 61_000 }),
        'Too many attempts to register. Try again in 2 minutes.',
      ],
      [refusal('M_FORBIDDEN', 403, 'No'), 'This homeserver doesn’t allow new accounts.'],
      [
        refusal('M_UNKNOWN', 400, 'What'),
        'Couldn’t create your account. The homeserver rejected the sign-up request.',
      ],
      [{ code: 'network', message: 'No answer.' }, 'No answer.'],
    ];
    await fill(view);
    for (const [refused, said] of cases) {
      await view.play('refuse', 'auth.register', refused);
      await register(view);
      await eventually(() => view.alerts(), [said]);
      assert.deepEqual(await formHolds(view), ['fern', SECRET, SECRET], String(said));
    }
    await view.play('allow', 'auth.register');
    await view.username.fill('robin');
    await register(view);
    await eventually(() => view.alerts(), ['This username is already taken.']);
    await view.username.fill('fern');
    await register(view);
    await view.inside();
  });

  check('two passwords that differ are not sent, and it says so', { at }, async (view) => {
    await fill(view);
    await view.confirm.fill('long enouhg');
    await register(view);
    await eventually(() => view.alerts(), ['The passwords do not match.']);
    assert.equal(await view.focused(), 'Confirm Password');
    assert.deepEqual(await view.asked('auth.register'), []);
    await view.confirm.fill(SECRET);
    await eventually(() => view.alerts(), []);
    await view.confirm.press('Enter');
    await view.inside();
  });

  check(
    'where no account can be made it says so, and asks again',
    { at, start: asks([[TOKEN]], { registration: 'disabled' }) },
    async (view) => {
      const said = {
        disabled: 'Registration has been disabled on this homeserver.',
        limited: 'Too many attempts to register. Try again in 30 seconds.',
        invalid: 'The homeserver didn’t provide any sign-up options.',
      };
      await view.text(said.disabled).waitFor();
      assert.equal(await view.username.count(), 0);
      await view.play('offer', 'example.org', { registration: 'limited', retryAfterMs: 30_000 });
      await view.server.press('Enter');
      await view.link('Sign In').click();
      await view.link('Register').click();
      await view.text(said.limited).waitFor();
      await view.play('offer', 'example.org', { registration: 'open', retryAfterMs: undefined });
      await view.button('Try Again').click();
      await view.username.waitFor();
      await view.link('Sign In').click();
      await view.play('refuse', 'auth.registerFlows', { code: 'network', message: 'No answer' });
      await view.link('Register').click();
      await view.text('Couldn’t load the sign-up options.').waitFor();
      await view.play('allow', 'auth.registerFlows');
      await view.button('Try Again').click();
      await view.username.waitFor();
    }
  );

  check(
    'only single sign-on, where the homeserver makes accounts that way alone',
    {
      at,
      start: asks([], { registration: 'disabled', sso: [{ id: 'one', name: 'Lantern' }] }),
    },
    async (view) => {
      assert.equal(await view.username.count(), 0);
      await view.button('Continue with Lantern').click();
      await view.page.getByRole('heading', { name: 'Provider' }).waitFor();
      assert.match(view.page.url(), /id\.example\.org/);
      assert.equal(new URL(view.page.url()).searchParams.get('action'), 'register');
      await view.page.getByRole('link', { name: 'Continue as Robin' }).click();
      await view.inside();
    }
  );

  check(
    'an account made without signing in leads to the login, its name filled in',
    { at, start: asks([['m.login.dummy']], { withoutSession: true }) },
    async (view) => {
      await fill(view);
      await register(view);
      await view.button('Sign In').waitFor();
      assert.equal(await view.username.inputValue(), 'fern');
      await view.password.fill(SECRET);
      await view.button('Sign In').click();
      await view.inside();
      assert.deepEqual(await view.play('listed'), [FERN]);
    }
  );

  check(
    'late answers: one account, whatever is pressed meanwhile',
    { at: '/login/example.org', start: asks([[TOKEN]]) },
    async (view) => {
      const { page } = view;
      await view.username.waitFor();
      await view.play('hold', 'auth.registerFlows');
      await view.link('Register').click();
      await page.getByText('Loading sign-up options…').waitFor();
      await view.play('release', 'auth.registerFlows');
      await fill(view, { 'Registration Token': 'weed' });
      await view.play('hold', 'auth.register');
      await register(view);
      await view.button('Register').click({ force: true });
      await page.keyboard.press('Enter');
      await page.waitForTimeout(100);
      assert.equal((await view.asked('auth.register')).length, 1);
      await view.play('release', 'auth.register');
      const again = step(view).getByRole('textbox');
      await again.fill('seedling');
      await view.play('hold', 'answer');
      await again.press('Enter');
      await eventually(() => view.button('Continue').isEnabled(), false);
      await again.press('Enter');
      assert.equal(await again.inputValue(), 'seedling');
      await page.waitForTimeout(100);
      assert.equal((await page.evaluate(() => window.mockBackend.replies())).length, 2);
      await view.play('release', 'answer');
      await view.inside();
      assert.deepEqual(await signedIn(view), [FERN]);
    }
  );

  check(
    'Back and a reload in the middle of a step make no account',
    { at: '/login/example.org', start: asks([[EMAIL]]) },
    async (view) => {
      const { page } = view;
      await view.link('Register').click();
      await fill(view, { Email: 'fern@example.org' });
      await register(view);
      await asksFor(view, 'Verification Request Sent', 'Step 1/1');
      await page.goBack();
      await eventually(() => view.at(), '/login/example.org');
      await step(view).waitFor({ state: 'detached' });
      await page.goForward();
      await view.confirm.waitFor();
      await fill(view, { Email: 'fern@example.org' });
      await register(view);
      await asksFor(view, 'Verification Request Sent', 'Step 1/1');
      await page.reload();
      await view.confirm.waitFor();
      assert.equal(await view.at(), at);
      await view.play('offer', 'example.org', { linkFollowed: true });
      await fill(view, { Email: 'fern@example.org' });
      await register(view);
      await view.button('Continue').click();
      await view.inside();
      assert.deepEqual(await signedIn(view), [FERN]);
    }
  );

  check(
    'the keyboard alone goes through every step',
    { at, start: asks([[TOKEN, EMAIL, TERMS]]) },
    async (view) => {
      const { keyboard } = view.page;
      await view.username.focus();
      const type = async (label, words) => {
        await eventually(() => view.focused(), label);
        await keyboard.type(words);
      };
      const tab = async (times) => {
        for (let step_ = 0; step_ < times; step_ += 1) await keyboard.press('Tab');
      };
      await type('Username', 'fern');
      await tab(1);
      await type('Password', SECRET);
      await tab(2);
      await type('Confirm Password', SECRET);
      await tab(2);
      await type('Registration Token', 'weed');
      await tab(1);
      await type('Email', 'fern@example.org');
      await tab(1);
      await keyboard.press('Space');
      await keyboard.press('Enter');
      await step(view).getByText('Unknown registration token').waitFor();
      await eventually(() => view.focused(), 'Registration Token');
      await keyboard.press('Control+A');
      await keyboard.type('seedling');
      await keyboard.press('Enter');
      // The focus goes on with the steps, where one more Enter answers nothing.
      await asksFor(view, 'Verification Request Sent', 'Step 2/3');
      await eventually(() => view.focused(), 'Step 2 of 3');
      await keyboard.press('Enter');
      await tab(1);
      assert.equal(await view.focused(), 'Continue');
      await keyboard.press('Enter');
      await step(view).getByRole('alert').getByText('was not opened yet').waitFor();
      assert.equal((await view.page.evaluate(() => window.mockBackend.replies())).length, 4);
      await eventually(() => view.focused(), 'Continue');
      await view.play('offer', 'example.org', { linkFollowed: true });
      await keyboard.press('Enter');
      await view.inside();
    }
  );

  check(
    'the keyboard alone goes through a step’s own page, and back to the form',
    { at, start: asks([[CAPTCHA]]) },
    async (view) => {
      const { page, context } = view;
      const { keyboard } = page;
      await fill(view);
      await keyboard.press('Enter');
      await step(view).waitFor();
      await keyboard.press('Escape');
      await eventually(() => view.focused(), 'Confirm Password');
      await keyboard.press('Enter');
      await step(view).waitFor();
      await keyboard.press('Tab');
      assert.equal(await view.focused(), 'Open the Page');
      const [own] = await Promise.all([context.waitForEvent('page'), keyboard.press('Enter')]);
      await own.close();
      await eventually(() => view.focused(), 'Continue');
      await keyboard.press('Enter');
      await step(view).getByRole('alert').waitFor();
      await eventually(() => view.focused(), 'Continue');
      await view.play('offer', 'example.org', { donePages: [CAPTCHA] });
      await keyboard.press('Enter');
      await view.inside();
    }
  );

  // --- The password reset -----------------------------------------------------

  const reset = '/reset-password/example.org';
  const newPassword = (view) => view.page.getByLabel('New Password', { exact: true });
  const fillReset = async (view, address = 'robin@example.org') => {
    await view.email.fill(address);
    await newPassword(view).fill(SECRET);
    await view.confirm.fill(SECRET);
  };
  const send = (view) => view.button('Reset Password').click();
  const mailed = (view) => view.over.getByText('Verification Request Sent');

  check('a password is reset, and is the one that signs in then', { at: reset }, async (view) => {
    await fillReset(view);
    await send(view);
    await mailed(view).waitFor();
    // Given up, the form is as it was.
    await giveUp(view);
    await mailed(view).waitFor({ state: 'detached' });
    assert.deepEqual(await formHolds(view), ['robin@example.org', SECRET, SECRET]);
    await send(view);
    await view.button('Continue').click();
    await view.over.getByText('The link in the email was not opened yet').waitFor();
    await view.play('offer', 'example.org', { linkFollowed: true });
    await view.button('Continue').click();
    const done = view.page.getByRole('dialog', { name: 'Password reset complete' });
    await done.waitFor();
    await done.getByRole('button', { name: 'Sign In', exact: true }).click();
    await eventually(() => view.at(), '/login/example.org');
    await eventually(() => view.username.inputValue(), 'robin@example.org');
    assert.equal(await view.username.inputValue(), 'robin@example.org');
    await view.password.fill(PASSWORD);
    await view.button('Sign In').click();
    await eventually(() => view.alerts(), ['Incorrect username or password.']);
    await view.password.fill(SECRET);
    await view.button('Sign In').click();
    await view.inside();
  });

  check(
    'a reset is sent once, and may ask for the password too',
    {
      at: reset,
      start: { servers: { 'example.org': { flows: [[EMAIL, 'm.login.password']] } } },
    },
    async (view) => {
      const { page } = view;
      await view.play('hold', 'auth.resetPassword');
      await fillReset(view);
      await view.confirm.press('Enter');
      await page.getByRole('status', { name: 'Resetting your password' }).waitFor();
      await page.keyboard.press('Enter');
      await view.button('Reset Password').click({ force: true });
      assert.equal(await view.email.isEnabled(), false);
      await view.play('release', 'auth.resetPassword');
      await mailed(view).waitFor();
      assert.equal((await view.asked('auth.resetPassword')).length, 1);
      await view.play('offer', 'example.org', { linkFollowed: true });
      await view.button('Continue').click();
      await view.over
        .getByText('Your homeserver asks for your password before it sets your new password.')
        .waitFor();
      await eventually(() => view.focused(), 'Password');
      await page.keyboard.type(PASSWORD);
      await page.keyboard.press('Enter');
      const done = page.getByRole('dialog', { name: 'Password reset complete' });
      await done.waitFor();
      await eventually(() => view.focused(), 'Sign In');
      // However it is closed, the login is next.
      await page.keyboard.press('Escape');
      await done.waitFor({ state: 'detached' });
      await eventually(() => view.at(), '/login/example.org');
      await eventually(() => view.username.inputValue(), 'robin@example.org');
      await view.password.fill(SECRET);
      await view.button('Sign In').click();
      await view.inside();
    }
  );

  check(
    'a password the homeserver asks for after the link is only wrong once someone typed it',
    {
      at: reset,
      start: { servers: { 'example.org': { flows: [[EMAIL, 'm.login.password']] } } },
    },
    async (view) => {
      const wrong = view.over.getByText('That is not your password.');
      await fillReset(view);
      await send(view);
      await mailed(view).waitFor();
      await view.play('offer', 'example.org', { linkFollowed: true });
      await view.button('Continue').click();
      await view.over.getByText('Your homeserver asks for your password before').waitFor();
      await view.page.waitForTimeout(200);
      assert.deepEqual(await view.alerts(), []);
      await eventually(() => view.focused(), 'Password');
      await view.page.keyboard.type('not this one');
      await view.page.keyboard.press('Enter');
      await wrong.waitFor();
      assert.equal(
        (await view.page.evaluate(() => window.mockBackend.replies())).filter(
          (reply) => reply?.stage === 'm.login.password'
        ).length,
        2
      );
      await view.page.keyboard.type(PASSWORD);
      await view.page.keyboard.press('Enter');
      await view.page.getByRole('dialog', { name: 'Password reset complete' }).waitFor();
    }
  );

  const said = 'Dirac requested another verification email.';
  const resend = (view) => view.over.getByRole('button', { name: 'Resend Email', exact: true });
  /** The addresses the homeserver was told to mail to by an answer. */
  const mailsAsked = async (view) =>
    (await view.page.evaluate(() => window.mockBackend.replies()))
      .map((reply) => reply?.sendTo)
      .filter(Boolean);
  const steps = {
    'a reset': {
      at: reset,
      start: { servers: { 'example.org': {} } },
      begin: async (view) => {
        await fillReset(view);
        await send(view);
      },
      // The first mail goes with the command.
      first: [],
      to: 'robin@example.org',
      end: (view) => view.page.getByRole('dialog', { name: 'Password reset complete' }).waitFor(),
    },
    'a registration': {
      at,
      start: asks([[EMAIL]]),
      begin: async (view) => {
        await fill(view, { Email: 'fern@example.org' });
        await register(view);
      },
      first: ['fern@example.org'],
      to: 'fern@example.org',
      end: (view) => view.inside(),
    },
  };
  for (const [what, { at: where, start, begin, first, to, end }] of Object.entries(steps)) {
    check(`the email of ${what} is sent again`, { at: where, start }, async (view) => {
      await begin(view);
      await mailed(view).waitFor();
      assert.deepEqual(await mailsAsked(view), first);
      await view.play('hold', 'answer');
      await resend(view).click();
      await eventually(() => resend(view).isEnabled(), false);
      // Nothing more goes while the homeserver answers.
      await resend(view).click({ force: true });
      await view.button('Continue').click({ force: true });
      await view.play('release', 'answer');
      await view.over.getByRole('status').getByText(said).waitFor();
      assert.deepEqual(await mailsAsked(view), [...first, to]);
      await view.play('offer', 'example.org', { linkFollowed: true });
      await view.button('Continue').click();
      await end(view);
      assert.deepEqual(await mailsAsked(view), [...first, to]);
    });

    check(
      `the email of ${what} is not sent again before the homeserver allows it`,
      { at: where, start },
      async (view) => {
        await begin(view);
        await mailed(view).waitFor();
        await view.play('offer', 'example.org', { mailLimitedMs: 6_000 });
        await resend(view).click();
        await eventually(
          () => view.alerts(),
          ['Too many requests for a verification email. Try again in 6 seconds.']
        );
        assert.equal(await view.focused(), 'Resend Email');
        await resend(view).click({ force: true });
        await view.page.waitForTimeout(100);
        assert.deepEqual(await mailsAsked(view), [...first, to]);
        assert.equal(await view.over.getByText(said).count(), 0);
        // The link of the mail before still counts meanwhile.
        assert.equal(await view.button('Continue').isEnabled(), true);
        await view.play('offer', 'example.org', { mailLimitedMs: undefined });
        await view.button('Continue').click();
        await eventually(() => view.alerts(), ['The link in the email was not opened yet']);
        // The button that waits still says so.
        const wait = view.over.getByText(/^You can resend the email in (\d seconds|a moment)\.$/);
        await wait.waitFor();
        assert.match(
          await resend(view).evaluate(
            (button) =>
              document.getElementById(button.getAttribute('aria-describedby'))?.innerText ?? ''
          ),
          /^You can resend the email in /
        );
        await eventually(() => resend(view).isEnabled(), true);
        assert.equal(await wait.count(), 0);
        await resend(view).click();
        await view.over.getByText(said).waitFor();
        assert.deepEqual(await mailsAsked(view), [...first, to, to]);
        // Without a time, it may be tried at once.
        await view.play('offer', 'example.org', { mailLimitedMs: 0 });
        await resend(view).click();
        await eventually(
          () => view.alerts(),
          ['Too many requests for a verification email. Try again later.']
        );
        assert.equal(await resend(view).isEnabled(), true);
        await view.play('offer', 'example.org', { linkFollowed: true });
        await view.button('Continue').click();
        await end(view);
      }
    );
  }

  check('what a reset is refused for is said in words', { at: reset }, async (view) => {
    const refuse = (...given) => view.play('refuse', 'auth.resetPassword', refusal(...given));
    const says = async (...words) => {
      await send(view);
      await eventually(() => view.alerts(), words);
    };
    await fillReset(view, 'nobody@example.org');
    await says('No account on this homeserver uses this email address.');
    assert.deepEqual(await formHolds(view), ['nobody@example.org', SECRET, SECRET]);
    await refuse('M_WEAK_PASSWORD', 400, 'Add a digit.');
    await says('Add a digit.');
    await refuse('M_LIMIT_EXCEEDED', 429, 'Too Many Requests', { retryAfterMs: 90_000 });
    await says('Too many password reset attempts. Try again in 2 minutes.');
    await refuse('M_LIMIT_EXCEEDED', 429, 'Too Many Requests');
    await says('Too many password reset attempts. Try again later.');
    await refuse('M_THREEPID_DENIED', 403, 'M_THREEPID_DENIED');
    await says('This homeserver doesn’t allow this email address.');
    await refuse('M_UNKNOWN', 400, 'M_UNKNOWN');
    await says('Your password hasn’t changed. Try again.');
    await refuse('M_THREEPID_AUTH_FAILED', 401, 'No validated 3pid session');
    await says(
      'Couldn’t verify your email address. Open the link in the latest verification email or request a new link.'
    );
    await refuse('M_BAD_JSON', 400, 'Missing param');
    await says(
      'Your homeserver couldn’t read the request. Check your email address and try again.'
    );
    await view.play('refuse', 'auth.resetPassword', { code: 'network', message: 'No answer.' });
    await says('No answer.');
    await view.play('allow', 'auth.resetPassword');
    await view.confirm.fill('another');
    await says('The passwords do not match.', 'No answer.');
    assert.equal((await view.asked('auth.resetPassword')).length, 9);
    // It goes with the field that differed.
    await view.confirm.fill('');
    await eventually(() => view.alerts(), ['No answer.']);
  });

  const GATEWAY = refusal('M_UNKNOWN', 504, 'the server returned an error: [504] <non-json bytes>');
  const UNSURE =
    'Dirac couldn’t confirm whether your password changed. Try signing in with your new password or reset it again.';
  const off = refusal('M_UNKNOWN', 400, 'Email resets are off.');
  /** Sends the form, and has the homeserver fail before it mailed anything. */
  const failsAtOnce = async (view, error, words) => {
    await view.play('refuse', 'auth.resetPassword', error);
    await send(view);
    await eventually(() => view.alerts(), [words]);
    await view.play('allow', 'auth.resetPassword');
  };
  /** The same, once the user went on after the email, which sends the new password. */
  const failsAtTheEnd = async (view, error, words) => {
    await view.play('refuse', 'answer', error);
    await send(view);
    await view.button('Continue').click();
    await eventually(() => view.alerts(), [words]);
    await view.play('allow', 'answer');
  };
  const goesThrough = async (view) => {
    await view.play('offer', 'example.org', { linkFollowed: true });
    await send(view);
    await view.button('Continue').click();
    const done = view.page.getByRole('dialog', { name: 'Password reset complete' });
    await done.getByRole('button', { name: 'Sign In', exact: true }).click();
    await view.username.waitFor();
    await view.play('offer', 'example.org', { linkFollowed: false });
    await view.open(reset);
    await newPassword(view).waitFor();
  };

  check(
    'a reset that nobody knows the end of is doubted for its own address alone',
    { at: reset },
    async (view) => {
      const unchanged = 'Your password hasn’t changed. Email resets are off.';
      const earlier = 'An earlier attempt may have changed your password. Email resets are off.';
      const wren = 'wren@example.org';
      await fillReset(view);
      await failsAtTheEnd(view, GATEWAY, UNSURE);
      await failsAtOnce(view, off, earlier);
      // One begun after it and given up, its link not opened, leaves the doubt.
      await view.play('offer', 'example.org', { linkFollowed: false });
      await send(view);
      await view.button('Continue').click();
      await view.over.getByText('was not opened yet').waitFor();
      await giveUp(view);
      await mailed(view).waitFor({ state: 'detached' });
      await failsAtOnce(view, off, earlier);
      await failsAtTheEnd(view, off, earlier);
      // However the address is written, and in the form that one comes back to.
      await view.open('/login/example.org');
      await view.username.waitFor();
      await view.open(reset);
      await newPassword(view).waitFor();
      await fillReset(view, 'Robin@Example.org');
      await failsAtOnce(view, off, earlier);
      // Another account knows nothing of it, and does not take it away.
      await fillReset(view, wren);
      await failsAtOnce(view, off, unchanged);
      await goesThrough(view);
      await fillReset(view);
      await failsAtOnce(view, off, earlier);
      await goesThrough(view);
      await fillReset(view);
      await failsAtOnce(view, off, unchanged);
    }
  );

  check(
    'before the new password went out nothing changed, whatever the homeserver answers',
    { at: reset },
    async (view) => {
      await fillReset(view);
      await failsAtOnce(
        view,
        refusal('M_UNKNOWN', 500, 'An error was encountered when sending the email'),
        'Your password hasn’t changed. An error was encountered when sending the email'
      );
      await failsAtOnce(view, GATEWAY, 'Your password hasn’t changed. Try again.');
      await failsAtOnce(view, { code: 'network', message: 'No answer.' }, 'No answer.');
      await failsAtOnce(view, off, 'Your password hasn’t changed. Email resets are off.');
      // An answer that was not taken did not change it either.
      await send(view);
      await view.button('Continue').click();
      await view.over.getByText('was not opened yet').waitFor();
      await giveUp(view);
      await mailed(view).waitFor({ state: 'detached' });
      await failsAtOnce(view, off, 'Your password hasn’t changed. Email resets are off.');
    }
  );

  check(
    'what the backend ends by itself is said, and what the user gives up is not',
    { at, start: asks([[EMAIL]]) },
    async (view) => {
      const ended = { code: 'cancelled', message: 'the account was shut down' };
      await fill(view, { Email: 'fern@example.org' });
      await view.play('refuse', 'auth.register', ended);
      await register(view);
      await eventually(() => view.alerts(), ['Couldn’t create your account.']);
      await view.open(reset);
      await newPassword(view).waitFor();
      await fillReset(view);
      await send(view);
      await mailed(view).waitFor();
      await giveUp(view);
      await mailed(view).waitFor({ state: 'detached' });
      assert.deepEqual(await view.alerts(), []);
      await failsAtOnce(view, ended, 'Your password hasn’t changed. Try again.');
      await failsAtTheEnd(view, ended, UNSURE);
    }
  );

  /** The address is as the page leaves it: one opened before that may be undone. */
  const arrived = (view, address) => eventually(() => view.at(), address);
  check(
    'a link without a homeserver fills in the form all the same',
    { at: '/login?username=fern' },
    async (view) => {
      await arrived(view, '/login/example.org');
      await eventually(() => view.username.inputValue(), 'fern');
      await view.open('/register?username=moss&email=moss@example.org&token=weed');
      await arrived(view, at);
      await view.confirm.waitFor();
      await eventually(() => view.username.inputValue(), 'moss');
      await view.open('/reset-password?email=robin@example.org');
      await arrived(view, reset);
      await newPassword(view).waitFor();
      await eventually(() => view.email.inputValue(), 'robin@example.org');
    }
  );

  const listed = { ...asks([[TOKEN, EMAIL]]), others: false, list: ['example.org'] };
  check(
    'a link for a homeserver that is not taken fills in nothing at another',
    {
      at: '/register/blocked.example?username=moss&email=moss@example.org&token=weed',
      start: listed,
    },
    async (view) => {
      const empty = ['', '', '', '', ''];
      await arrived(view, at);
      await view.confirm.waitFor();
      assert.deepEqual(await formHolds(view), empty);
      await view.open('/login/blocked.example?username=moss');
      await arrived(view, '/login/example.org');
      await view.button('Sign In').waitFor();
      assert.equal(await view.username.inputValue(), '');
      // Also where the homeserver shown is known already.
      await view.open('/register/blocked.example?username=moss&token=weed');
      await arrived(view, at);
      await view.confirm.waitFor();
      assert.deepEqual(await formHolds(view), empty);
      await view.open('/reset-password/blocked.example?email=robin@example.org');
      await arrived(view, reset);
      await newPassword(view).waitFor();
      assert.equal(await view.email.inputValue(), '');
      // The same homeserver in other letters is the one meant.
      await view.open('/register/https%3A%2F%2FExample.org?username=moss&token=weed');
      await arrived(view, at);
      await view.page.getByLabel('Registration Token', { exact: true }).waitFor();
      await eventually(() => formHolds(view), ['moss', '', '', 'weed', '']);
    }
  );

  check(
    'nor does it in Add Account',
    {
      at: '/home/!harbor:example.org?addAccount=register&addAccountServer=blocked.example&username=moss&token=weed',
      start: { ...listed, signedIn: ['@robin:example.org'] },
    },
    async (view) => {
      const inputs = () =>
        view.page
          .getByTestId('add-account')
          .locator('form input')
          .evaluateAll((all) => all.map((one) => one.value));
      await view.confirm.waitFor();
      assert.deepEqual(await inputs(), ['', '', '', '', '']);
      assert.equal((await view.at()).includes('weed'), false);
    }
  );
});
