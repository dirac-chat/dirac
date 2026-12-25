/** How the browsers name a function of a WebAssembly module in a stack. */
const WASM_FRAME = /wasm:\/\/|wasm-function|\[wasm code\]/;
const STACK_RAN_OUT = /call stack|too much recursion/i;

/** Whether a browser says so that the stack ran out. */
export const stackRanOut = (message: unknown): boolean =>
  typeof message === 'string' && STACK_RAN_OUT.test(message);

/**
 * Whether an error nobody caught cut the backend off in the middle of its
 * work, which leaves it unusable: its locks stay taken, and whatever waits
 * for them never answers. So does a trap (a panic), the browser's stack that
 * ran out, and an exception of the page's code that went through it. An
 * error of the worker's own code leaves the backend whole.
 */
export const wasmBroken = (error: unknown): boolean => {
  if (error instanceof WebAssembly.RuntimeError) return true;
  const { name, message, stack } = (error ?? {}) as Partial<Error>;
  if ((name === 'RangeError' || name === 'InternalError') && stackRanOut(message)) return true;
  return typeof stack === 'string' && WASM_FRAME.test(stack);
};
