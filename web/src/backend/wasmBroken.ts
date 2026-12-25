/** How the browsers name a function of a WebAssembly module in a stack. */
const WASM_FRAME = /wasm:\/\/|wasm-function|\[wasm code\]/;
const STACK_RAN_OUT = /call stack|too much recursion/i;

/** Whether a browser says so that the stack ran out. */
export const stackRanOut = (message: unknown): boolean =>
  typeof message === 'string' && STACK_RAN_OUT.test(message);

/**
 * Whether an error is a trap (a panic), or the browser's stack that ran out:
 * the backend was cut off in the middle of its work.
 */
export const wasmTrapped = (error: unknown): boolean => {
  if (error instanceof WebAssembly.RuntimeError) return true;
  const { name, message } = (error ?? {}) as Partial<Error>;
  return (name === 'RangeError' || name === 'InternalError') && stackRanOut(message);
};

/**
 * Whether an error that nobody caught, and that is no rejected promise's, cut
 * the backend off in the middle of its work, which leaves it unusable: its
 * locks stay taken, and whatever waits for them never answers. So does a
 * trap, and an exception of the page's code that went through it. An error of
 * the worker's own code leaves the backend whole.
 *
 * Of a promise only a trap counts (`wasmTrapped`): the backend's tasks run
 * outside of promises, and one that its call into the page's code left
 * rejected has the backend in its stack as well, though nothing broke.
 */
export const wasmBroken = (error: unknown): boolean => {
  if (wasmTrapped(error)) return true;
  const { stack } = (error ?? {}) as Partial<Error>;
  return typeof stack === 'string' && WASM_FRAME.test(stack);
};
