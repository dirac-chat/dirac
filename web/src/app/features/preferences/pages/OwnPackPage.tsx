import React from 'react';
import { PackEditor } from '../packs/PackEditor';
import { useOwnPack } from '../packs/useOwnPack';

/** The account's own emojis and stickers, to add to and to change. */
export function OwnPackPage() {
  const { key, known, content, place, empty } = useOwnPack();
  if (!known) return null;
  return (
    <PackEditor
      packKey={key}
      content={content}
      place={place}
      deleting={{
        title: 'Starting over',
        act: 'Empty your pack',
        question: 'This empties your pack on all your devices.',
        run: empty,
      }}
    />
  );
}
