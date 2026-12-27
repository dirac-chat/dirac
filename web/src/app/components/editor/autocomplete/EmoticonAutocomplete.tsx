import React, { useMemo } from 'react';
import { Box, Icon, Icons, toRem } from 'folds';
import { UseAsyncSearchOptions } from '../../../hooks/useAsyncSearch';
import { usePackNames, useRelevantPacks } from '../../../hooks/usePacks';
import { useRecentEmoji } from '../../../hooks/useRecentEmoji';
import { ImagePack, ImageUsage, PackImageReader } from '../../../plugins/custom-emoji';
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
import { usePictureHeld, usePicturesHeld } from '../../../state/hooks/picturesHeld';

export type EmoticonAutocompleteProps = Omit<SuggestionsProps, 'roomId'> & { roomId?: string };

type Emoticon = IEmoji | PackImageReader;

const SEARCH: UseAsyncSearchOptions = { matchOptions: { contain: true } };

const PICTURE = { width: toRem(24), height: toRem(24), objectFit: 'contain' } as const;

const keyOf = (emoticon: Emoticon): string =>
  emoticon instanceof PackImageReader ? emoticon.url : emoticon.unicode;

/**
 * What tells apart, without their pictures, the packs' emoji that have a name
 * together: the name of each one's pack.
 */
const packNamesOf = (
  packs: ImagePack[],
  names: (string | null)[]
): ((emoticon: PackImageReader) => string | undefined) => {
  const all = packs.flatMap((pack, at) =>
    pack.getImages(ImageUsage.Emoticon).map((image) => ({ image, name: names[at] }))
  );
  const times = new Map<string, number>();
  all.forEach(({ image: { shortcode } }) => times.set(shortcode, (times.get(shortcode) ?? 0) + 1));
  const named = new Map<PackImageReader | string, string>();
  const addressOf = ({ shortcode, url }: PackImageReader) => `${shortcode} ${url}`;
  all.forEach(({ image, name }) => {
    if (!name || (times.get(image.shortcode) ?? 0) < 2) return;
    named.set(image, name);
    // One used before is known by its address and name alone.
    if (!named.has(addressOf(image))) named.set(addressOf(image), name);
  });
  return (emoticon) => named.get(emoticon) ?? named.get(addressOf(emoticon));
};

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
  const held = usePictureHeld(keyOf(emoticon));
  if (emoticon instanceof PackImageReader) {
    if (held) {
      return (
        <Box style={PICTURE} alignItems="Center" justifyContent="Center" shrink="No">
          <Icon src={Icons.Smile} size="200" style={{ opacity: 0.5 }} />
        </Box>
      );
    }
    return (
      <PackMedia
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
  const held = usePicturesHeld();
  const names = usePackNames(packs);
  const packNames = held ? packNamesOf(packs, names) : undefined;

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
          detail={emoticon instanceof PackImageReader ? packNames?.(emoticon) : undefined}
        >
          :{emoticon.shortcode}:
        </Suggestion>
      ))}
    </SuggestionList>
  );
}
