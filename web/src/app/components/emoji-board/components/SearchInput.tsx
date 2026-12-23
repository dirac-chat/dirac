import React, { ChangeEventHandler, useRef } from 'react';
import { Chip, Icon, Icons, Input, Text } from 'folds';
import { mobileOrTablet } from '../../../utils/user-agent';

type SearchInputProps = {
  /** What was searched for last; the text in the box can be newer. */
  query?: string;
  /** What is typed can be sent as a reaction. */
  allowTextCustomEmoji?: boolean;
  onChange: ChangeEventHandler<HTMLInputElement>;
  onTextReactionSelect: (text: string) => void;
};
export function SearchInput({
  query,
  allowTextCustomEmoji,
  onChange,
  onTextReactionSelect,
}: SearchInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const react = () => {
    const text = inputRef.current?.value.trim();
    if (text) onTextReactionSelect(text);
  };

  return (
    <Input
      ref={inputRef}
      variant="SurfaceVariant"
      size="400"
      // The space at the end belongs to the name the box is known by.
      placeholder={allowTextCustomEmoji ? 'Search or Text Reaction ' : 'Search'}
      maxLength={50}
      // On a phone or a tablet the keyboard would cover half of the board.
      autoFocus={!mobileOrTablet()}
      onChange={onChange}
      after={
        allowTextCustomEmoji && query ? (
          <Chip
            type="button"
            variant="Primary"
            radii="Pill"
            outlined
            after={<Icon size="50" src={Icons.ArrowRight} />}
            onClick={react}
          >
            <Text size="L400">React</Text>
          </Chip>
        ) : (
          <Icon size="50" src={Icons.Search} />
        )
      }
    />
  );
}
