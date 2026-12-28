import React, { FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Box, Chip, Icon, Icons, Input, Text, config } from 'folds';
import { mobileOrTablet } from '../../utils/user-agent';
import { addressParams } from '../room/side-search/sideSearch';
import { SearchFieldText } from './searchField.css';

type SearchFieldProps = {
  /** The words searched, as the address has them; empty without any. */
  term: string;
  autoFocus: boolean;
  onSend: (words: string) => void;
  onClear: () => void;
};

/**
 * Where the words of a search are typed. It shows those of the address, also
 * as Back and Forward change them, but never over words that were typed and
 * not sent.
 */
export function SearchField({ term, autoFocus, onSend, onClear }: SearchFieldProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState(term);
  // The words last sent, or taken from the address: any others are not sent yet.
  const settled = useRef(term.trim());
  // Those sent (none, once cleared) while the page does not show their search yet.
  const underway = useRef<string | undefined>(undefined);

  const follow = (words: string) => {
    const now = input.current?.value.trim() ?? '';
    // Blanks around the words are left as they were typed.
    if (now === settled.current && now !== words.trim()) setTyped(words);
    settled.current = words.trim();
    underway.current = undefined;
  };
  const followNow = useRef(follow);
  followNow.current = follow;

  useLayoutEffect(() => followNow.current(term), [term]);
  // Back before the search sent was ever drawn changes nothing for the page:
  // it goes from the address it shows to the same one.
  useEffect(() => {
    const onStep = () => {
      if (underway.current !== undefined) followNow.current(addressParams().get('term') ?? '');
    };
    window.addEventListener('popstate', onStep);
    return () => window.removeEventListener('popstate', onStep);
  }, []);

  const settle = (words: string) => {
    settled.current = words;
    underway.current = words === term.trim() ? undefined : words;
  };
  const send = (evt: FormEvent) => {
    evt.preventDefault();
    const words = typed.trim();
    if (!words) return;
    // The keyboard goes, so that the results can be seen.
    if (mobileOrTablet()) input.current?.blur();
    settle(words);
    onSend(words);
  };
  const clear = () => {
    setTyped('');
    settle('');
    onClear();
  };

  return (
    <Box as="form" direction="Column" gap="100" onSubmit={send}>
      <span data-spacing-node />
      <Text as="label" htmlFor={id} size="L400">
        Search
      </Text>
      <Input
        ref={input}
        id={id}
        name="searchInput"
        className={SearchFieldText}
        style={{ paddingRight: config.space.S300 }}
        size="500"
        variant="Background"
        placeholder="Search by keyword"
        drawnPlaceholder
        autoComplete="off"
        autoFocus={autoFocus}
        value={typed}
        onChange={(evt) => setTyped(evt.currentTarget.value)}
        before={<Icon size="200" src={Icons.Search} />}
        after={
          term ? (
            <Chip
              key="clear"
              type="button"
              variant="Secondary"
              size="400"
              radii="Pill"
              outlined
              after={<Icon size="50" src={Icons.Cross} />}
              onClick={clear}
            >
              <Text size="B300">Clear</Text>
            </Chip>
          ) : (
            <Chip key="send" type="submit" variant="Primary" size="400" radii="Pill" outlined>
              <Text size="B300">Enter</Text>
            </Chip>
          )
        }
      />
    </Box>
  );
}
