import type { Member } from '../../../../backend/protocol.gen';
import { UseAsyncSearchOptions, orderSearchItems } from '../../../hooks/useAsyncSearch';
import { normalize } from '../../../utils/AsyncSearch';
import { memberSearchStrings } from '../memberList';

/** Finds the words anywhere in a name, whatever spaces are in either. */
export const ANYWHERE: UseAsyncSearchOptions = { matchOptions: { contain: true } };

const WITH_SPACES: UseAsyncSearchOptions = {
  ...ANYWHERE,
  normalizeOptions: { ignoreWhitespace: false },
};

/**
 * Those found, the closest first. A last name is a word of its own here, so
 * for "marsh" Cleo Marsh stands before Marshall. Whom the words name only
 * without regard to spaces ("cleomarsh") comes after them, in the order found.
 */
export const closestFirst = (typed: string, found: readonly Member[]): Member[] =>
  orderSearchItems(
    normalize(typed.trim(), WITH_SPACES.normalizeOptions),
    [...found],
    memberSearchStrings,
    WITH_SPACES
  );

/** Whether a result for `query` answers what was typed. */
export const answers = (query: string, typed: string): boolean => normalize(typed) === query;
