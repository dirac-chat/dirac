import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { compareNames, normalForm } from './unicode';
import { otherAddress } from './linkWords';
import { orderMentions } from '../components/editor/autocomplete/mentionOrder';
import { matching } from '../features/message-search/filters/pickOrder';
import { findPeople } from '../features/people-finder/people';
import { isMeant } from '../features/preferences/room/members';
import { searchableName } from '../hooks/indexedMentions';
import { textHighlightRanges } from '../notifications/textHighlights';
import type { Member } from '../../backend/protocol.gen';

const ACCENTS = `a${'\u0301\u0316'.repeat(15_000)}`;

test('a text of nothing but accents takes no longer than another', () => {
  const works: Record<string, () => unknown> = {
    'normal form': () =>
      (['NFC', 'NFD', 'NFKC', 'NFKD'] as const).map((form) => normalForm(ACCENTS, form)),
    order: () => compareNames(ACCENTS, 'harbor'),
    'words of a link': () => otherAddress(ACCENTS, 'https://example.org/'),
    'mention order': () =>
      orderMentions(
        [ACCENTS],
        'har',
        new Map(),
        (name) => name,
        (name) => [name]
      ),
    'people of a search': () => matching([ACCENTS], 'har', (name) => [name]),
    'people found': () => findPeople([{ userId: '@a:example.org', name: ACCENTS }], 'har'),
    'members of a room': () =>
      isMeant({ userId: '@a:example.org', displayName: ACCENTS } as Member, 'har'),
    'name to look up': () => searchableName(ACCENTS),
    highlights: () =>
      textHighlightRanges(`${ACCENTS} harbor`, [{ text: 'harbor', mode: 'whole_word' }]),
  };
  Object.entries(works).forEach(([name, work]) => {
    const before = performance.now();
    work();
    const took = performance.now() - before;
    assert.ok(took < 100, `${name}: ${Math.round(took)} ms`);
  });
});

test('accents as people write them stay, in every form', () => {
  const vietnamese = 'ệ';
  assert.equal(normalForm(vietnamese, 'NFD'), 'e\u0323\u0302');
  assert.equal(normalForm('e\u0302\u0323', 'NFC'), vietnamese);
  assert.equal(normalForm('ｶﾞ', 'NFKC'), 'ガ');
  assert.equal(normalForm('ｶﾞ', 'NFC'), 'ｶﾞ');
  const thirty = `o${'\u0301'.repeat(30)}`;
  assert.equal(normalForm(thirty, 'NFD'), thirty);
  assert.equal(normalForm(`${thirty}\u0301`, 'NFD'), thirty);
  assert.deepEqual(['Zoe', 'Éva', 'eve', 'Ann'].sort(compareNames), ['Ann', 'Éva', 'eve', 'Zoe']);
});

test('a mark after very many accents stands where it should', () => {
  const text = `${ACCENTS} harbor`;
  const at = text.indexOf('harbor');
  assert.deepEqual(textHighlightRanges(text, [{ text: 'harbor', mode: 'whole_word' }]), [
    { start: at, end: at + 6 },
  ]);
});

test('texts are brought into a normal form here alone', () => {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // What the user typed or picked just now.
  const own = ['features/create/draft.ts', 'features/message-search/filters/ReactionPicker.tsx'];
  const found = readdirSync(app, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => /(?<!\.test)\.tsx?$/.test(file) && file !== 'utils/unicode.ts')
    .filter((file) => /\.normalize\(/.test(readFileSync(path.join(app, file), 'utf8')));
  assert.deepEqual(found.sort(), own);
});
