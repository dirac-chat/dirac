// Here and not in scripts/, since this directory builds by itself.

/** The calls `env` asks for: Element Call's where it says nothing. */
export function callsOf(env = process.env) {
  const calls = env.DIRAC_CALLS || 'element';
  if (calls !== 'element' && calls !== 'own') {
    throw new Error(`DIRAC_CALLS is "${calls}": it must be "element" or "own"`);
  }
  return calls;
}
