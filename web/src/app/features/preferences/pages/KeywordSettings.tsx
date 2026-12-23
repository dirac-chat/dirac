import React, { FormEventHandler, useRef, useState } from 'react';
import { Icon, Icons, Input, Text } from 'folds';
import { useSetting } from '../../../state/preferences';
import { MAX_TEXT } from '../../../state/preferences/table';
import type { PageProps } from '../SettingsPlace';
import { SealedMark, WhyLocked, useSharedNote } from '../Kept';
import { Act, Segments } from '../controls';
import { Row, Section } from '../rows';
import { Problem } from '../useAct';
import * as controls from '../controls.css';
import * as css from '../rows.css';

/** The words that notify the account, and how they are looked for. */
export function KeywordSettings({ who, accounts }: PageProps) {
  const shared = useSharedNote(accounts);
  const [words, setWords] = useSetting('keywords', who.account);
  const [match, setMatch] = useSetting('keywordMatch', who.account);
  const [typed, setTyped] = useState('');
  const [tooLong, setTooLong] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const shown = [...new Set(words)];

  const add: FormEventHandler = (evt) => {
    evt.preventDefault();
    const word = typed.trim();
    if (word.length > MAX_TEXT) {
      setTooLong(true);
      return;
    }
    if (word && !words.includes(word)) setWords([...words, word]);
    setTyped('');
    field.current?.focus();
  };
  const remove = (word: string) => {
    const at = shown.indexOf(word);
    setWords(words.filter((one) => one !== word));
    // The focus stays among the words, where the next one can be removed.
    const buttons = list.current?.querySelectorAll('button');
    (buttons?.[at + 1] ?? buttons?.[at - 1] ?? field.current)?.focus();
  };

  return (
    <Section
      title="Keywords"
      note={shared}
      mark={<SealedMark name="keywords" account={who.account} />}
    >
      <WhyLocked name="keywords" account={who.account} />
      <Row
        s="keywords"
        title="Words that notify you"
        note={shown.length === 0 ? 'None yet.' : undefined}
        under={
          <>
            {shown.length > 0 && (
              <div ref={list} role="list" aria-label="Keywords" className={css.WordList}>
                {shown.map((word) => (
                  <span key={word} role="listitem" className={css.Word}>
                    <Text as="span" size="T300">
                      {word}
                    </Text>
                    <button
                      type="button"
                      className={css.WordRemove}
                      aria-label={`Remove ${word}`}
                      onClick={() => remove(word)}
                    >
                      <Icon src={Icons.Cross} size="50" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <form className={css.Words} onSubmit={add}>
              <div className={controls.Field}>
                <Input
                  ref={field}
                  variant="Secondary"
                  size="400"
                  radii="400"
                  placeholder="Add a word"
                  aria-label="Add a word"
                  aria-invalid={tooLong || undefined}
                  autoComplete="off"
                  value={typed}
                  onChange={(evt: React.ChangeEvent<HTMLInputElement>) => {
                    setTyped(evt.target.value);
                    setTooLong(false);
                  }}
                />
              </div>
              {typed.trim() && (
                <Act submit icon={Icons.Plus}>
                  Add
                </Act>
              )}
              {tooLong && <Problem>{`A keyword has at most ${MAX_TEXT} characters.`}</Problem>}
            </form>
          </>
        }
      />
      <Row s="keywordMatch" below>
        <Segments
          label="Match"
          value={match}
          options={[
            { value: 'wholeWord', label: 'Whole words' },
            { value: 'substring', label: 'Inside words too' },
          ]}
          onChange={setMatch}
        />
      </Row>
    </Section>
  );
}
