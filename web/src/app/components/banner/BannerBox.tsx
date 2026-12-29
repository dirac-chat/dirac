import React from 'react';
import { Avatar } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { nameInitials } from '../../utils/common';
import { getMxIdLocalPart } from '../../utils/matrix';
import { BANNER, CropBox } from '../crop';
import { UserAvatar } from '../user-avatar';
import { useSaveBanner } from './useSaveBanner';
import * as css from './banner.css';
import { PicturesAsked } from '../../state/hooks/picturesHeld';

type BannerBoxProps = {
  /** The account whose banner it becomes: the one this is rendered for. */
  account: AccountSummary;
  /** The picture chosen for it. */
  file: File;
  /** Once it is saved or given up. */
  onClose: () => void;
};

/** Asks which part of a picture is the account's banner, and stays until that is saved. */
export function BannerBox({ account, file, onClose }: BannerBoxProps) {
  const save = useSaveBanner();
  return (
    <CropBox
      frame={BANNER}
      file={file}
      title="Banner"
      stageLabel="Banner, moved with the arrow keys"
      over={
        <PicturesAsked>
          <Avatar className={css.Person}>
            <UserAvatar
              userId={account.account}
              src={account.avatarUrl}
              alt=""
              renderFallback={() => (
                <span className={css.Initial}>
                  {nameInitials(account.displayName ?? getMxIdLocalPart(account.account))}
                </span>
              )}
            />
          </Avatar>
        </PicturesAsked>
      }
      accept="Save"
      onAccept={save}
      onClose={onClose}
    />
  );
}
