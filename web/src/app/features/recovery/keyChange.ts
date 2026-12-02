import { BackendError } from '../../../backend/client';

/**
 * Whether keeping or dropping a new Recovery Key failed because another
 * change of key, made in another window, replaced it: the key the dialog
 * showed then opens nothing, and trying again cannot help.
 */
export function keyChangeReplaced(error: unknown): boolean {
  return error instanceof BackendError && error.code === 'not_found';
}
