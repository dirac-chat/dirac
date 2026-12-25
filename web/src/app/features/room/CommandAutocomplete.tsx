import React, { useMemo } from 'react';
import { createCommandElement } from '../../components/editor';
import {
  Suggestion,
  SuggestionList,
  SuggestionsProps,
  useSuggested,
  useTake,
} from '../../components/editor/autocomplete/suggestions';
import { useCanStartPoll } from '../../components/poll-create/pollPermission';
import { SearchItemStrGetter, UseAsyncSearchOptions } from '../../hooks/useAsyncSearch';
import { Command, DESCRIPTIONS } from '../../hooks/commands/descriptions';

const SEARCH: UseAsyncSearchOptions = { matchOptions: { contain: true } };
const COMMANDS = Object.keys(DESCRIPTIONS) as Command[];
const nameOf: SearchItemStrGetter<Command> = (name) => name;

/** The commands that `/` and what follows it may mean. */
export function CommandAutocomplete(props: SuggestionsProps) {
  const {
    roomId,
    query: { text },
    requestClose,
  } = props;
  const canStartPoll = useCanStartPoll(roomId);
  const take = useTake(props);

  const commands = useMemo(
    () => COMMANDS.filter((name) => name !== Command.Poll || canStartPoll),
    [canStartPoll]
  );
  const { found, findNow } = useSuggested(commands, nameOf, text, SEARCH);
  const offered = found ?? commands;
  const takeCommand = (name: Command) => take(createCommandElement(name));

  const takeFirst = () => {
    const [first] = findNow() ?? commands;
    if (first) takeCommand(first);
  };

  return (
    <SuggestionList heading="Commands" requestClose={requestClose} onTab={takeFirst}>
      {offered.map((name) => (
        <Suggestion
          key={name}
          onTake={() => takeCommand(name)}
          description={DESCRIPTIONS[name]}
        >{`/${name}`}</Suggestion>
      ))}
    </SuggestionList>
  );
}
