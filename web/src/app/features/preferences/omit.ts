/** A record, whose entries can all be absent, without some of them. */
export const omit = <V>(record: Record<string, V>, ...keys: string[]): Record<string, V> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
