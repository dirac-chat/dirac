import test from 'node:test';
import assert from 'node:assert/strict';

// Browser code that reads `localStorage`; Node has none.
const store = new Map<string, string>();
// While set, writing the storage fails, as when it is full.
let full = false;
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (full) throw new Error('QuotaExceededError');
    store.set(key, value);
  },
  removeItem: (key: string) => {
    store.delete(key);
  },
};

const load = () => import('./encUrlPreview');

test('a room whose encryption is not known gets no previews, whatever the answers', async () => {
  const { linkPreviewsShown } = await load();
  const unknown = { encrypted: false, encryptionKnown: false };
  assert.equal(linkPreviewsShown(unknown, true, true), false);
  assert.equal(linkPreviewsShown(undefined, true, true), false);
});

test('an encrypted room follows the answer for encrypted rooms, another room the setting', async () => {
  const { linkPreviewsShown } = await load();
  const encrypted = { encrypted: true, encryptionKnown: true };
  const plain = { encrypted: false, encryptionKnown: true };
  assert.equal(linkPreviewsShown(encrypted, true, false), false);
  assert.equal(linkPreviewsShown(encrypted, false, true), true);
  assert.equal(linkPreviewsShown(plain, true, false), true);
  assert.equal(linkPreviewsShown(plain, false, true), false);
});

test("one account's answer is not another's, and goes with its account", async () => {
  const { chooseEncUrlPreview, readEncUrlPreview, forgetEncUrlPreview } = await load();
  store.clear();
  chooseEncUrlPreview('@ana:example.org', true);
  assert.deepEqual(readEncUrlPreview('@ana:example.org'), { decided: true, show: true });
  assert.deepEqual(readEncUrlPreview('@ben:example.net'), { decided: false, show: false });
  forgetEncUrlPreview('@ana:example.org');
  assert.deepEqual(readEncUrlPreview('@ana:example.org'), { decided: false, show: false });
});

test('an answer forgotten in another tab is not used here, whatever this tab read before', async () => {
  const { chooseEncUrlPreview, readEncUrlPreview } = await load();
  store.clear();
  // This tab used the account's answer, then stopped listening (the room
  // closed, another account was shown).
  chooseEncUrlPreview('@ana:example.org', true);
  assert.equal(readEncUrlPreview('@ana:example.org').show, true);
  // Another tab removes the account and adds it again: the answer is gone
  // from the storage, and this tab heard nothing of it.
  store.delete('encUrlPreview@ana:example.org');
  assert.deepEqual(readEncUrlPreview('@ana:example.org'), { decided: false, show: false });
});

test('sending the question away holds for that account only', async () => {
  const { dismissEncUrlPreviewPrompt, encUrlPreviewPromptDismissed, forgetEncUrlPreview } =
    await load();
  dismissEncUrlPreviewPrompt('@ana:example.org');
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), true);
  assert.equal(encUrlPreviewPromptDismissed('@ben:example.net'), false);
  // Removed, and added again later, the account is asked again.
  forgetEncUrlPreview('@ana:example.org');
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), false);
});

test('a removal in another tab asks again in this one, whatever this tab heard', async () => {
  const { dismissEncUrlPreviewPrompt, encUrlPreviewPromptDismissed, readEncUrlPreview } =
    await load();
  store.clear();
  dismissEncUrlPreviewPrompt('@ana:example.org');
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), true);
  // Sending the question away is no answer.
  assert.deepEqual(readEncUrlPreview('@ana:example.org'), { decided: false, show: false });
  // Another tab removes the account (and adds it again): the record goes from
  // the storage, and this tab, which heard nothing, asks again.
  store.delete('encUrlPreview@ana:example.org');
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), false);
});

test('a dismissal holds in its own tab only, and an answer is kept over it', async () => {
  const { chooseEncUrlPreview, dismissEncUrlPreviewPrompt, encUrlPreviewPromptDismissed } =
    await load();
  store.clear();
  // Another tab of the page sent the question away for this account.
  store.set(
    'encUrlPreview@ana:example.org',
    JSON.stringify({ decided: false, show: false, dismissedIn: ['another-tab'] })
  );
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), false);
  dismissEncUrlPreviewPrompt('@ana:example.org');
  assert.equal(encUrlPreviewPromptDismissed('@ana:example.org'), true);
  assert.equal(
    (JSON.parse(store.get('encUrlPreview@ana:example.org') ?? '{}') as { dismissedIn: string[] })
      .dismissedIn.length,
    2
  );
  chooseEncUrlPreview('@ana:example.org', true);
  dismissEncUrlPreviewPrompt('@ana:example.org');
  assert.deepEqual(JSON.parse(store.get('encUrlPreview@ana:example.org') ?? '{}'), {
    decided: true,
    show: true,
  });
});

test('a stored answer of another shape counts as not asked', async () => {
  const { readEncUrlPreview } = await load();
  store.clear();
  store.set('encUrlPreview@cy:example.com', JSON.stringify({ decided: 'yes', show: 1 }));
  assert.deepEqual(readEncUrlPreview('@cy:example.com'), { decided: false, show: false });
  store.set('encUrlPreview@dee:example.com', '{');
  assert.deepEqual(readEncUrlPreview('@dee:example.com'), { decided: false, show: false });
});

test('a dismissal the storage could not keep still goes with a removal in another tab', async () => {
  const { dismissEncUrlPreviewPrompt, encUrlPreviewPromptDismissed } = await load();
  store.clear();
  // Another tab sent the question away; this tab cannot write the storage.
  store.set(
    'encUrlPreview@eve:example.org',
    JSON.stringify({ decided: false, show: false, dismissedIn: ['another-tab'] })
  );
  full = true;
  try {
    dismissEncUrlPreviewPrompt('@eve:example.org');
    // Kept here, for this tab.
    assert.equal(encUrlPreviewPromptDismissed('@eve:example.org'), true);
    // Another tab removes the account: this tab, which heard nothing, asks again.
    store.delete('encUrlPreview@eve:example.org');
    assert.equal(encUrlPreviewPromptDismissed('@eve:example.org'), false);
  } finally {
    full = false;
  }
});
