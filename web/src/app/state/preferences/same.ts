/** Whether two values of settings say the same, whatever the order of their names. */
export const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const names = Object.keys(a);
  return (
    names.length === Object.keys(b).length &&
    names.every(
      (name) =>
        name in b &&
        sameValue((a as Record<string, unknown>)[name], (b as Record<string, unknown>)[name])
    )
  );
};
