import React, { useRef } from 'react';
import { Chip, Icon, Icons, Input, Text } from 'folds';
import { mobileOrTablet } from '../../../utils/user-agent';

type SearchInputProps = {
  onType: (text: string) => void;
  /** Something is searched for; what is in the box can be newer than that. */
  searching: boolean;
  /** Sends the text as a reaction; without it none is offered. */
  sendText?: (text: string) => void;
};
/** The box over the list. */
export function SearchInput({ onType, searching, sendText }: SearchInputProps) {
  const box = useRef<HTMLInputElement>(null);
  const send = () => {
    const text = box.current?.value.trim();
    if (text) sendText?.(text);
  };
  const sendButton = (
    <Chip
      type="button"
      variant="Primary"
      outlined
      radii="Pill"
      onClick={send}
      after={<Icon size="50" src={Icons.ArrowRight} />}
    >
      <Text size="L400">React</Text>
    </Chip>
  );

  return (
    <Input
      // On a phone or a tablet the keyboard would cover half of the board.
      autoFocus={!mobileOrTablet()}
      // The space at the end belongs to the name the box is known by.
      placeholder={sendText ? 'Search or type a reaction ' : 'Search'}
      maxLength={50}
      size="400"
      variant="SurfaceVariant"
      after={sendText && searching ? sendButton : <Icon size="50" src={Icons.Search} />}
      onChange={({ currentTarget }) => onType(currentTarget.value)}
      ref={box}
    />
  );
}
