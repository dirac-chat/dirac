import React, { useMemo, useState } from 'react';
import { Icon, Icons, Input } from 'folds';
import type { JsonValue } from '../../../../backend/protocol.gen';
import { Act } from '../controls';
import { LinkRow, Row } from '../rows';
import { JsonDialog, Named } from './JsonDialog';
import * as css from '../controls.css';

export type ListedEvent = Named & { content: JsonValue };

const idOf = ({ type, stateKey }: Named) => JSON.stringify([type, stateKey ?? null]);

/**
 * Events by their type, found by typing a part of it; a press opens one, to
 * read or to change it, and another can be added.
 */
export function EventList({
  entries,
  what,
  title,
  names,
  maySave = () => true,
  riskOf,
  onSave,
}: {
  entries: readonly ListedEvent[];
  /** What they are called in a sentence, as "account data". */
  what: string;
  /** What the dialog of one of them is called. */
  title: string;
  /** What a new one is named by. */
  names: (keyof Named)[];
  maySave?: (type: string) => boolean;
  /** What saving a type can do; asked about before it is done. */
  riskOf?: (type: string) => string | undefined;
  onSave: (event: ListedEvent) => Promise<unknown>;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string>();
  const [adding, setAdding] = useState(false);
  const shown = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    return entries
      .filter(({ type }) => type.toLowerCase().includes(wanted))
      .sort(
        (a, b) => a.type.localeCompare(b.type) || (a.stateKey ?? '').localeCompare(b.stateKey ?? '')
      );
  }, [entries, query]);
  const now = entries.find((entry) => idOf(entry) === open);
  const unnamed: Named = names.includes('stateKey') ? { type: '', stateKey: '' } : { type: '' };
  return (
    <>
      <Row title={entries.length === 1 ? '1 entry' : `${entries.length.toLocaleString()} entries`}>
        <Act icon={Icons.Plus} label={`Add ${what}`} onClick={() => setAdding(true)}>
          Add
        </Act>
      </Row>
      <div className={css.WideField}>
        <Input
          variant="Secondary"
          size="400"
          radii="400"
          aria-label={`Find ${what} by its type`}
          placeholder="Find by type"
          value={query}
          before={<Icon size="100" src={Icons.Search} />}
          onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setQuery(evt.target.value)}
        />
      </div>
      {shown.map((entry) => (
        <LinkRow
          key={idOf(entry)}
          title={entry.type}
          note={entry.stateKey || undefined}
          onClick={() => setOpen(idOf(entry))}
        />
      ))}
      {entries.length > 0 && shown.length === 0 && <Row title="No type has that in it" />}
      {now && (
        <JsonDialog
          title={title}
          named={now}
          content={now.content}
          riskOf={riskOf}
          onSave={maySave(now.type) ? onSave : undefined}
          onClose={() => setOpen(undefined)}
        />
      )}
      {adding && (
        <JsonDialog
          title={`New ${title}`}
          named={unnamed}
          names={names}
          content={{}}
          riskOf={riskOf}
          onSave={onSave}
          onClose={() => setAdding(false)}
        />
      )}
    </>
  );
}
