/** Commands fail with an error, or with the words alone. */
export const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
