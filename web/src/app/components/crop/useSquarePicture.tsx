import React, { useCallback, useState } from 'react';
import { selectFile } from '../../utils/dom';
import { CropBox } from './CropBox';
import { PICTURE } from './cut';

/**
 * Chooses the picture of a person, a room or a space: `choose` asks for a
 * file, `box` then for the part of it to use, and `take` gets that. Render
 * `box` beside what `choose` stands in. Given up, nothing is taken.
 */
export const useSquarePicture = (take: (file: File) => void) => {
  const [file, setFile] = useState<File>();
  const choose = useCallback(async () => {
    const chosen = await selectFile('image/*');
    if (chosen) setFile(chosen);
  }, []);
  const box = file && (
    <CropBox
      frame={PICTURE}
      file={file}
      // Placeholders, until the words are written: the title, what it is for a
      // screen reader, and the button.
      title="Picture"
      stageLabel="Picture, moved with the arrow keys"
      accept="Use picture"
      enter
      onAccept={({ file: cut }) => {
        // What is done with it goes on without the box.
        take(cut);
      }}
      onClose={() => setFile(undefined)}
    />
  );
  return { choose, box };
};
