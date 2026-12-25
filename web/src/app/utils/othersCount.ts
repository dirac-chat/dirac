/** How a sentence that names a few people counts the rest of them. */
export const othersCount = (count: number): string => (count === 1 ? '1 other' : `${count} others`);
