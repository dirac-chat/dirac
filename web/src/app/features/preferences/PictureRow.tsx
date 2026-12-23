import React, { ReactNode } from 'react';
import { Icons, Text } from 'folds';
import type { SettingId } from './catalogue';
import { Act } from './controls';
import { useEditable } from './editable';
import { Row } from './rows';
import { Problem, useAct } from './useAct';
import { PictureOf, usePictureUpload } from './usePictureUpload';

/** The picture of an account, a room or a space, with what changes it. */
export function PictureRow({
  s,
  title,
  of,
  note,
  face,
  has,
  save,
  lasts,
}: {
  s?: SettingId;
  title?: string;
  /** Whose picture it is, for a screen reader. */
  of: string;
  note?: string;
  face: ReactNode;
  /** Whether there is a picture to remove. */
  has: boolean;
  /** Keeps a picture by its `mxc:` address, or none. */
  save: (mxc?: string) => Promise<unknown>;
  /** Where one is saved at once: what is chosen goes on when the page is left. */
  lasts?: PictureOf;
}) {
  const editable = useEditable();
  const upload = usePictureUpload(save, lasts);
  const removing = useAct();
  const { step } = upload;
  const problem = upload.problem ?? removing.problem;
  return (
    <Row
      s={s}
      title={title}
      before={face}
      note={
        step ? (
          <Text as="span" size="T200" role="status">
            {step}
          </Text>
        ) : (
          note
        )
      }
      under={problem && <Problem>{problem}</Problem>}
    >
      {editable && step && step !== 'Saving…' && <Act onClick={upload.cancel}>Cancel</Act>}
      {editable && !step && (
        <>
          {upload.problem && (
            <Act icon={Icons.Reload} onClick={() => upload.retry()}>
              Try again
            </Act>
          )}
          <Act
            icon={Icons.Photo}
            label={`Change the picture of ${of}`}
            disabled={removing.busy}
            // One that was not removed is replaced now.
            onClick={() => upload.choose(removing.clear).catch(() => undefined)}
          >
            Change
          </Act>
          {has && (
            <Act
              label={`Remove the picture of ${of}`}
              busy={removing.busy}
              onClick={() => {
                // One that did not go up is given up with it.
                upload.cancel();
                removing.run(() => save(undefined));
              }}
            >
              Remove
            </Act>
          )}
        </>
      )}
    </Row>
  );
}
