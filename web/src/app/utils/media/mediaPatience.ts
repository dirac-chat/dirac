import { isNativeMediaSrc } from './mediaClient';

/**
 * How long the apps' backend may take to give a small picture. It gives it
 * whole, so nothing is seen of it on its way, and ends a fetch in which nothing
 * comes itself.
 */
const NATIVE_WAIT_MS = 2 * 60_000;

/**
 * Aborts `controller` once nothing came of `src` for `ms`: over a slow network
 * a picture may take longer than that in all. `moved` says that something came,
 * `end` that all did.
 */
export const abortWhenStill = (controller: AbortController, src: string, ms: number) => {
  const wait = isNativeMediaSrc(src) ? NATIVE_WAIT_MS : ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => clearTimeout(timer);
  const moved = () => {
    end();
    timer = setTimeout(() => controller.abort(), wait);
  };
  moved();
  return { moved, end };
};
