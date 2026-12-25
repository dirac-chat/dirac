import React, { useMemo, useRef, useState } from 'react';
import { Button, Text } from 'folds';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { useNamesShared } from '../../../hooks/useNamesShared';
import { useRecentEmoji } from '../../../hooks/useRecentEmoji';
import { PackImageReader } from '../../../plugins/custom-emoji';
import { IEmoji, useEmojiCatalog } from '../../../plugins/emoji';
import { FILTER_NAMES } from '../filterValues';
import {
  ReactionSearchFilter,
  ReactionSearchPredicate,
  stampKey,
  useSearchIndexState,
} from '../searchIndex';
import {
  PickField,
  PickFrame,
  PickList,
  PickRowData,
  Picker,
  PickerTrigger,
  useInSight,
} from './PickBox';
import { Emoji, EmojiPicture, PersonPicture } from './pictures';
import { chosenFrom, keepOrder, matching } from './pickOrder';
import { WithMembers, peopleRows } from './pickers';
import { useCalledAlike } from './usePeopleNamed';
import { Beside, usePickPeople, useSuggestionsReady, useWaited } from './usePickPeople';
import * as css from './pick.css';

const FOUND = 24;

const native = (emoji: IEmoji): Emoji => {
  const unicode = emoji.unicode.normalize('NFC');
  return {
    canonicalKey: `u:${unicode}`,
    reactionKind: 'unicode',
    reactionUnicode: unicode,
    shortcode: emoji.shortcode,
  };
};
const custom = (mxc: string, shortcode: string): Emoji => ({
  canonicalKey: `c:${mxc}`,
  reactionKind: 'custom',
  reactionMxcUrl: mxc,
  shortcode,
});
/** Tells one filter of reactions from another. */
export const reactionFilterKey = ({ reactions = [], sender }: ReactionSearchPredicate): string =>
  `${reactions
    .map((one) => one.canonicalKey)
    .sort()
    .join(' ')} ${sender ?? ''}`;

/** The emoji for the typed words, those of the rooms before the others; or the most used. */
const useEmojiFor = (asked: string, scope: string[]) => {
  const command = useCommand();
  const account = useAccount();
  const recent = useRecentEmoji(FOUND, 'reaction', true);
  const catalog = useEmojiCatalog();
  const words = asked.trim().replace(/^:|:$/g, '').toLowerCase();
  const read = useKeptRead({
    view: ['search.emoji', account, scope, words],
    revision: stampKey(useSearchIndexState()),
    read: () => command('search.emoji', { rooms: scope, query: words, limit: 12 }),
    enabled: !!words && scope.length > 0,
  });
  const waited = useWaited(words);
  const ready = !words || scope.length === 0 || read.current || !!read.error || waited;
  const found = useMemo(() => {
    if (!words) {
      return recent.map((one) =>
        one instanceof PackImageReader ? custom(one.url, one.shortcode) : native(one)
      );
    }
    const own = [...(read.data?.items ?? [])]
      .sort((a, b) => b.uses - a.uses)
      .map((one) => custom(one.key, one.shortcode));
    const standard = matching(catalog?.emojis ?? [], words, (one) => [
      one.shortcode,
      one.label,
      ...(one.shortcodes ?? []),
    ]);
    return [...own, ...standard.slice(0, FOUND).map(native)];
  }, [words, recent, read.data, catalog]);
  // Those of before show until these are known, and what comes later still
  // goes to their end.
  const shown = useRef<{ words: string; emoji: Emoji[] }>({ words: '', emoji: [] });
  if (ready) {
    const byKey = new Map(found.map((one) => [one.canonicalKey, one]));
    const before = shown.current.words === words ? shown.current.emoji : [];
    const order = keepOrder(
      before.map((one) => one.canonicalKey),
      [...byKey.keys()]
    );
    shown.current = { words, emoji: order.flatMap((key) => byKey.get(key) ?? []) };
  }
  return {
    emoji: shown.current.emoji,
    loading: !!words && (!ready || !catalog),
    failed: !!read.error,
  };
};

type ReactionProps = {
  scope: string[];
  filters?: ReactionSearchFilter;
  onChange: (next?: ReactionSearchFilter) => void;
};

function ReactionBox({
  scope,
  beside,
  filters,
  onChange,
  onClose,
}: ReactionProps & { beside: Beside; onClose: () => void }) {
  const [active, setActive] = useState<'emoji' | 'person'>('emoji');
  const [emojiAsked, setEmojiAsked] = useState('');
  const [personAsked, setPersonAsked] = useState('');
  const [picked, setPicked] = useState<Emoji[]>([]);
  const [sender, setSender] = useState<string>();
  const found = useEmojiFor(emojiAsked, scope);
  const [list, inSight] = useInSight();
  const people = usePickPeople('reactionSenders', scope, personAsked, beside, inSight);
  const has = (emoji: Emoji) => picked.some((one) => one.canonicalKey === emoji.canonicalKey);
  const without = (key: string) => picked.filter((one) => one.canonicalKey !== key);
  const add = () => {
    const next: ReactionSearchPredicate = {
      reactions: picked.length > 0 ? picked : undefined,
      sender,
    };
    const others = (filters?.predicates ?? []).filter(
      (one) => reactionFilterKey(one) !== reactionFilterKey(next)
    );
    onChange({ predicates: [...others, next] });
    onClose();
  };
  const by = sender ? people.personOf(sender) : undefined;
  const alike = useCalledAlike(by ? [{ kind: 'reactionSenders', name: by.name }] : [], scope);
  const shared = useNamesShared(
    by ? [...alike, { userId: by.userId, displayName: by.name }] : [],
    beside.roomId
  );
  const emojiRows: PickRowData[] = found.emoji.map((emoji) => ({
    key: emoji.canonicalKey,
    title: `:${emoji.shortcode}:`,
    picture: <EmojiPicture emoji={emoji} />,
    short: true,
    picked: has(emoji),
    onPick: () => {
      setPicked(has(emoji) ? without(emoji.canonicalKey) : [...picked, emoji]);
      setEmojiAsked('');
    },
  }));
  return (
    <PickFrame
      title={FILTER_NAMES.reactions}
      onClose={onClose}
      fields={
        <>
          <PickField
            label="Emoji"
            placeholder={picked.length > 0 ? 'or another' : 'Any emoji'}
            asked={emojiAsked}
            onAsked={setEmojiAsked}
            onClose={onClose}
            onFocus={() => {
              setActive('emoji');
              setPersonAsked('');
            }}
            held={picked.map((emoji) => ({
              key: emoji.canonicalKey,
              name: `:${emoji.shortcode}:`,
              picture: <EmojiPicture emoji={emoji} size={20} />,
              bare: true,
            }))}
            onOut={(key) => setPicked(without(key))}
          />
          <PickField
            label="By"
            placeholder={by ? '' : 'By anyone'}
            asked={personAsked}
            onAsked={setPersonAsked}
            onClose={onClose}
            onFocus={() => {
              setActive('person');
              setEmojiAsked('');
            }}
            held={
              by && [
                {
                  key: by.userId,
                  name: by.name,
                  userId: shared.has(by.userId) ? by.userId : undefined,
                  picture: <PersonPicture person={by} size={20} />,
                },
              ]
            }
            onOut={() => setSender(undefined)}
          />
        </>
      }
    >
      {active === 'emoji' ? (
        <PickList
          key="emoji"
          groups={[{ heading: emojiAsked.trim() ? undefined : 'Recent emoji', rows: emojiRows }]}
          nothing={emojiAsked.trim() ? 'No emoji found' : undefined}
          loading={found.loading}
          failed={found.failed ? 'Some emoji may be missing.' : undefined}
        />
      ) : (
        <PickList
          key="person"
          list={list}
          groups={peopleRows(
            people,
            'reactionSenders',
            personAsked,
            // Whoever is picked stands in the field above, and in place in the list.
            { ...chosenFrom(sender ? [sender] : []), top: [] },
            (userId) => {
              setSender(sender === userId ? undefined : userId);
              setPersonAsked('');
            }
          )}
          nothing="Nobody found"
          loading={people.waiting || people.looking}
          coming={people.coming}
          failed={people.failed ? 'Some people may be missing.' : undefined}
        />
      )}
      <div className={css.Foot}>
        <Button size="300" radii="400" disabled={picked.length === 0 && !sender} onClick={add}>
          <Text as="span" size="B300">
            Add
          </Text>
        </Button>
      </div>
    </PickFrame>
  );
}

export function ReactionPicker({ trigger, ...props }: ReactionProps & { trigger?: PickerTrigger }) {
  useSuggestionsReady('reactionSenders', props.scope);
  return (
    <Picker title={FILTER_NAMES.reactions} trigger={trigger}>
      {(close) => (
        <WithMembers scope={props.scope}>
          {(beside) => <ReactionBox {...props} beside={beside} onClose={close} />}
        </WithMembers>
      )}
    </Picker>
  );
}
