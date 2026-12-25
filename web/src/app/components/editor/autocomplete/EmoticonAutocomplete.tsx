import React, { useMemo } from 'react';
import { Box, toRem } from 'folds';
import { UseAsyncSearchOptions } from '../../../hooks/useAsyncSearch';
import { useRelevantPacks } from '../../../hooks/usePacks';
import { useRecentEmoji } from '../../../hooks/useRecentEmoji';
import { ImageUsage, PackImageReader } from '../../../plugins/custom-emoji';
import type { IEmoji } from '../../../plugins/emoji';
import { emojis } from '../../../plugins/emoji-catalog';
import { getEmoticonSearchStr } from '../../../plugins/utils';
import { PackMedia } from '../../PackMedia';
import { createEmoticonElement } from '../utils';
import {
  MOST_OFFERED,
  Suggestion,
  SuggestionList,
  SuggestionsProps,
  useSuggested,
  useTake,
} from './suggestions';

export type EmoticonAutocompleteProps = Omit<SuggestionsProps, 'roomId'> & { roomId?: string };

type Emoticon = IEmoji | PackImageReader;

const SEARCH: UseAsyncSearchOptions = { matchOptions: { contain: true } };

const PICTURE = { width: toRem(24), height: toRem(24), objectFit: 'contain' } as const;

const keyOf = (emoticon: Emoticon): string =>
  emoticon instanceof PackImageReader ? emoticon.url : emoticon.unicode;

/** Names each row for React. Two packs can have the same picture under the same name. */
const rowKeys = (offered: Emoticon[]): string[] => {
  const seen = new Map<string, number>();
  return offered.map((emoticon) => {
    const id = `${emoticon.shortcode} ${keyOf(emoticon)}`;
    const before = seen.get(id) ?? 0;
    seen.set(id, before + 1);
    return `${id} ${before}`;
  });
};

function EmoticonPicture({ emoticon }: { emoticon: Emoticon }) {
  if (emoticon instanceof PackImageReader) {
    return (
      <PackMedia
        asked
        interactive={false}
        mxc={emoticon.url}
        info={emoticon.info}
        size={32}
        alt={emoticon.shortcode}
        style={PICTURE}
      />
    );
  }
  return (
    <Box as="span" shrink="No" style={{ fontSize: toRem(24), lineHeight: toRem(24) }}>
      {emoticon.unicode}
    </Box>
  );
}

/**
 * The emoji that `:` and what follows it may mean. It brings the whole
 * catalog with it, so only `LazyEmoticonAutocomplete` imports it.
 */
export function EmoticonAutocomplete(props: EmoticonAutocompleteProps) {
  const {
    roomId,
    query: { text },
    requestClose,
  } = props;
  const packs = useRelevantPacks(ImageUsage.Emoticon, roomId);
  const mostUsed = useRecentEmoji(MOST_OFFERED, 'message', true);
  const take = useTake(props);

  const all = useMemo<Emoticon[]>(
    () => [...packs.flatMap((pack) => pack.getImages(ImageUsage.Emoticon)), ...emojis],
    [packs]
  );
  const { found, findNow } = useSuggested(all, getEmoticonSearchStr, text, SEARCH);
  const offered = (found ?? mostUsed).slice(0, MOST_OFFERED);

  const keys = rowKeys(offered);

  const takeEmoticon = (emoticon: Emoticon) =>
    take(createEmoticonElement(keyOf(emoticon), emoticon.shortcode));

  const takeFirst = () => {
    const [first] = findNow() ?? mostUsed;
    if (first) takeEmoticon(first);
  };

  return (
    <SuggestionList heading="Emojis" requestClose={requestClose} onTab={takeFirst}>
      {offered.map((emoticon, index) => (
        <Suggestion
          key={keys[index]}
          onTake={() => takeEmoticon(emoticon)}
          before={<EmoticonPicture emoticon={emoticon} />}
        >
          :{emoticon.shortcode}:
        </Suggestion>
      ))}
    </SuggestionList>
  );
}
