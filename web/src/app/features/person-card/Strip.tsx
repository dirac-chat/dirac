import React, { ReactNode, useEffect, useRef, useState } from 'react';
import colorMXID from '../../../util/colorMXID';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';
import { usePictureHue } from '../../hooks/usePictureNameColor';
import * as css from './card.css';

/** One banner over the strip, seen from when it can be drawn on. */
function BannerPicture({ mxc, onDrawn }: { mxc: string; onDrawn: (mxc: string) => void }) {
  const { src, onError } = useAvatarMedia(mxc, { banner: true, eager: true });
  const [drawn, setDrawn] = useState(false);
  if (!src) return null;
  return (
    <img
      className={css.Banner}
      data-drawn={drawn}
      data-testid="profile-banner"
      src={src}
      alt=""
      draggable={false}
      onLoad={() => {
        setDrawn(true);
        onDrawn(mxc);
      }}
      onError={onError}
    />
  );
}

/**
 * The top of the card: a strip in the person's colors, and their banner over
 * it once it can be drawn. The colors are those of their picture, the same
 * one the card shows; a picture without any takes the person's own color in.
 */
export function Strip({
  userId,
  picture,
  banner,
  own,
  children,
}: {
  userId: string;
  picture: string | undefined;
  /** The address of the banner to show now, if any. */
  banner: string | undefined;
  /** Whether it is one's own, with words on its plates. */
  own: boolean;
  children: ReactNode;
}) {
  const { src } = useAvatarMedia(picture, { size: css.FACE, eager: true });
  const hue = usePictureHue(picture);
  // The colors of the last picture stay until those of the next are there.
  const last = useRef<{ src: string; hue: number | null }>(undefined);
  if (src && hue !== undefined) last.current = { src, hue };
  if (!picture) last.current = undefined;
  const face = last.current;
  // The strip keeps the height a banner gave it: nothing on the card moves
  // back when the banner is taken away.
  const [openedHigh] = useState(banner !== undefined);
  const [high, setHigh] = useState(openedHigh);
  useEffect(() => {
    if (banner !== undefined) setHigh(true);
  }, [banner]);
  // Another banner takes the place of this one when it can be drawn.
  const [drawn, setDrawn] = useState<string>();
  const layers =
    banner === undefined ? [] : [...new Set([drawn, banner])].filter((mxc) => mxc !== undefined);

  return (
    <div
      className={css.Strip}
      data-banner={high}
      data-grows={high && !openedHigh}
      style={{ color: colorMXID(userId) }}
    >
      {face && (
        <img
          className={css.Blurred}
          data-colorless={face.hue === null}
          src={face.src}
          alt=""
          draggable={false}
        />
      )}
      {layers.map((mxc) => (
        <BannerPicture key={mxc} mxc={mxc} onDrawn={setDrawn} />
      ))}
      <div className={css.Plates} data-own={own}>
        {children}
      </div>
    </div>
  );
}
