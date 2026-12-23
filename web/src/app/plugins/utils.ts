import type { SearchItemStrGetter } from '../hooks/useAsyncSearch';
import { PackImageReader } from './custom-emoji';
import type { IEmoji } from './emoji';

/** What an emoji, of a pack or a standard one, is found by. */
export const getEmoticonSearchStr: SearchItemStrGetter<PackImageReader | IEmoji> = (emoticon) => {
  const shortcode = `:${emoticon.shortcode}:`;
  if (emoticon instanceof PackImageReader) {
    return emoticon.body ? [shortcode, emoticon.body] : shortcode;
  }
  return [shortcode, emoticon.label, ...(emoticon.shortcodes ?? [])];
};
