import type { UiaAsk } from '../../../backend/protocol.gen';

type TermsPolicy = { id: string; name: string; url: string; version?: string };

export const TERMS_UNAVAILABLE =
  'Your homeserver did not provide a valid link for every required policy. Contact your homeserver administrator.';

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const webUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
};

export function termsPolicies({ params }: Pick<UiaAsk, 'params'>, language: string) {
  const stage = asObject(params['m.login.terms']);
  const required = Object.entries(asObject(stage?.policies) ?? {});
  const preferred = language.toLowerCase();
  const primaryLanguage = (locale: string) => locale.split('-')[0];
  const primary = primaryLanguage(preferred);

  const policies = required.flatMap(([id, entry]): TermsPolicy[] => {
    const policy = asObject(entry);
    const translations = Object.entries(policy ?? {}).flatMap(([locale, value]) => {
      if (locale === 'version') return [];
      const translation = asObject(value);
      const url = webUrl(translation?.url);
      if (!url) return [];
      const name = typeof translation?.name === 'string' ? translation.name.trim() : '';
      return [{ locale: locale.toLowerCase(), name: name || id.trim() || url, url }];
    });
    const chosen =
      translations.find(({ locale }) => locale === preferred) ??
      translations.find(({ locale }) => locale === primary) ??
      translations.find(({ locale }) => primaryLanguage(locale) === primary) ??
      translations.find(({ locale }) => locale === 'en') ??
      translations.find(({ locale }) => primaryLanguage(locale) === 'en') ??
      translations[0];
    if (!chosen) return [];
    const version = typeof policy?.version === 'string' ? policy.version : undefined;
    return [{ id, name: chosen.name, url: chosen.url, version }];
  });

  return { policies, complete: required.length > 0 && policies.length === required.length };
}

/** Only reuse consent when the challenge asks for the same documents shown on the form. */
export function termsConsent(terms: ReturnType<typeof termsPolicies>): string | undefined {
  if (!terms.complete) return undefined;
  return JSON.stringify(terms.policies.map(({ id, url, version }) => [id, url, version]).sort());
}
