import React, { useRef, useState } from 'react';
import { Icons } from 'folds';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { BannerBox } from '../../../components/banner';
import { useAvatarMedia } from '../../../hooks/useAvatarMedia';
import { useProfile, useSetBanner } from '../../../hooks/useProfile';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import colorMXID from '../../../../util/colorMXID';
import { selectFile } from '../../../utils/dom';
import { bannerOf } from '../../places/profileBanner';
import { Act } from '../controls';
import { Row } from '../rows';
import { Problem, useAct } from '../useAct';
import * as css from './banner.css';

/** The account's banner as its card shows it; without one the colors that stand there. */
function BannerFace({ who, banner }: { who: AccountSummary; banner?: string }) {
  const media = useAvatarMedia(banner, { banner: true, eager: true });
  const picture = useAvatarMedia(who.avatarUrl, { size: 64, eager: true, enabled: !banner });
  // The last one stays until another can be drawn.
  const last = useRef<string>(undefined);
  if (media.src) last.current = media.src;
  if (!banner) last.current = undefined;
  const shown = last.current;
  return (
    <div className={css.Face} style={{ color: colorMXID(who.account) }} data-testid="banner-face">
      {!banner && picture.src && (
        <img className={css.Blurred} src={picture.src} alt="" draggable={false} />
      )}
      {shown && (
        <img
          className={css.Fill}
          src={shown}
          alt=""
          draggable={false}
          onError={media.onError}
          data-banner
        />
      )}
    </div>
  );
}

/** The wide picture at the top of the account's card, with what changes it. */
export function BannerRow({ who }: { who: AccountSummary }) {
  const profile = useProfile(who.account);
  const setBanner = useSetBanner();
  const removing = useAct();
  const [file, setFile] = useState<File>();
  const banner = bannerOf(profile.data);
  const choose = async () => {
    const chosen = await selectFile('image/*');
    if (chosen) setFile(chosen);
  };
  return (
    <>
      <Row
        s="banner"
        before={<BannerFace who={who} banner={banner} />}
        under={removing.problem && <Problem>{removing.problem}</Problem>}
      >
        <Act
          icon={Icons.Photo}
          label={`Change the banner of ${nameOf(who)}`}
          disabled={removing.busy}
          onClick={() => choose().catch(() => undefined)}
        >
          Change
        </Act>
        {banner && (
          <Act
            label={`Remove the banner of ${nameOf(who)}`}
            busy={removing.busy}
            onClick={() => removing.run(() => setBanner())}
          >
            Remove
          </Act>
        )}
      </Row>
      {file && <BannerBox account={who} file={file} onClose={() => setFile(undefined)} />}
    </>
  );
}
