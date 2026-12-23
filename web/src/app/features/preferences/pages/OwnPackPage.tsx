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
      note="Yours in every room, on every device."
      deleting={{
        title: 'Starting over',
        act: 'Empty your pack',
        note: 'Takes out every picture, the name and the credits.',
        question: 'Every picture, the name and the credits go, on all your devices.',
        run: empty,
      }}
    />
  );
}
