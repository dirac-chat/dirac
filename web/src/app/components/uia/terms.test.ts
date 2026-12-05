import assert from 'node:assert/strict';
import { test } from 'node:test';
import { termsConsent, termsPolicies } from './terms';

const ask = (policies: Record<string, unknown>) => ({ params: { 'm.login.terms': { policies } } });
const link = (name: string) => ({ name, url: `https://example.org/${name}` });

test('prefers the requested locale, its base language and then English', () => {
  const question = ask({
    privacy: { de: link('de'), en: link('en'), fr: link('fr'), 'fr-CA': link('fr-CA') },
  });
  assert.equal(termsPolicies(question, 'fr-ca').policies[0]?.name, 'fr-CA');
  assert.equal(termsPolicies(question, 'fr-FR').policies[0]?.name, 'fr');
  assert.equal(termsPolicies(question, 'nl').policies[0]?.name, 'en');
});

test('skips invalid preferred and English URLs before choosing a fallback', () => {
  const question = ask({
    privacy: { fr: { url: 'missing' }, en: { url: 'ftp://example.org/terms' }, de: link('de') },
    rules: { en: { name: ' ', url: 'http://example.org/rules?q=1#read' } },
  });
  const terms = termsPolicies(question, 'fr');
  assert.equal(terms.complete, true);
  assert.deepEqual(
    terms.policies.map(({ name, url }) => [name, url]),
    [
      ['de', 'https://example.org/de'],
      ['rules', 'http://example.org/rules?q=1#read'],
    ]
  );
});

test('a missing required URL makes partial, entirely invalid and empty terms ineligible for consent', () => {
  const privacy = { en: { url: 'ftp://example.org/privacy' } };
  const mixed = termsPolicies(ask({ privacy, rules: { en: link('rules') } }), 'en');
  assert.deepEqual(
    mixed.policies.map(({ id }) => id),
    ['rules']
  );
  const cases = [mixed, termsPolicies(ask({ privacy }), 'en'), termsPolicies(ask({}), 'en')];
  cases.forEach((terms) => {
    assert.equal(terms.complete, false);
    assert.equal(termsConsent(terms), undefined);
  });
});

test('consent follows each policy ID, link and version independent of policy order', () => {
  const privacy = { version: '1', en: link('privacy') };
  const rules = { en: link('rules') };
  const consent = (policies: Record<string, unknown>) =>
    termsConsent(termsPolicies(ask(policies), 'en'));
  const accepted = consent({ privacy, rules });
  assert.ok(accepted);
  assert.equal(consent({ rules, privacy }), accepted);
  assert.notEqual(consent({ privacy: { ...privacy, version: '2' }, rules }), accepted);
  assert.notEqual(consent({ privacy: { ...privacy, en: link('new-privacy') }, rules }), accepted);
  assert.notEqual(consent({ privacy, newRules: rules }), accepted);
  assert.notEqual(consent({ privacy }), accepted);
});
