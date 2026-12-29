import React, { ReactNode } from 'react';
import { Icons, Text } from 'folds';
import { useSquarePicture } from '../../components/crop';
import type { SettingId } from './catalogue';
import { Act } from './controls';
import { useEditable } from './editable';
import { Row } from './rows';
import { Problem, useAct } from './useAct';
import { usePictureUpload } from './usePictureUpload';
import { PicturesAsked } from '../../state/hooks/picturesHeld';

/** The picture of an account, a room, a space or a pack, with what changes it. */
export function PictureRow({
  s,
  title,
  of,
  note,
  face,
  has,
  whole = false,
  save,
}: {
  s?: SettingId;
  title?: string;
  /** Whose picture it is, for a screen reader. */
  of: string;
  note?: string;
  face: ReactNode;
  /** Whether there is a picture to remove. */
  has: boolean;
  /** Whether it is shown whole, whatever its shape: then nothing is cut off. */
  whole?: boolean;
  /** Keeps a picture by its `mxc:` address, or none. */
  save: (mxc?: string) => Promise<unknown>;
}) {
  const editable = useEditable();
  const upload = usePictureUpload(save);
  const square = useSquarePicture(upload.start);
  const choose = whole ? upload.choose : square.choose;
  const removing = useAct();
  const { step } = upload;
  const problem = upload.problem ?? removing.problem;
  return (
    <>
      <Row
        s={s}
        title={title}
        before={<PicturesAsked>{face}</PicturesAsked>}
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
              onClick={() => choose().catch(() => undefined)}
            >
              Change
            </Act>
            {has && (
              <Act
                label={`Remove the picture of ${of}`}
                busy={removing.busy}
                onClick={() => removing.run(() => save(undefined))}
              >
                Remove
              </Act>
            )}
          </>
        )}
      </Row>
      {square.box}
    </>
  );
}
