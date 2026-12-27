import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { usePicturesHeld } from '../../state/hooks/picturesHeld';
import { useBanner } from '../../hooks/useBanner';
import * as css from './picture.css';

const onVisibility = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
};

/**
 * One banner, seen from when it can be drawn. A moving one stands still at
 * first, and moves from when its first frame is ready: that is the same
 * picture, so nothing is seen of the change. In a window that nobody sees it
 * is not there, and costs nothing.
 */
function OneBanner({ mxc, onDrawn }: { mxc: string; onDrawn: (mxc: string) => void }) {
  const loaded = useBanner(mxc);
  const hidden = useSyncExternalStore(onVisibility, () => document.hidden);
  const pictures = hidden ? { still: loaded.still } : loaded;
  // What is shown stays, also while it is loaded in another way.
  const last = useRef<string>(undefined);
  last.current = pictures.still ?? last.current;
  const [drawn, setDrawn] = useState(false);
  const [ready, setReady] = useState<string>();
  const [alone, setAlone] = useState<string>();
  const moving = useRef<HTMLImageElement>(null);
  const draw = () => {
    setDrawn(true);
    onDrawn(mxc);
  };
  useEffect(() => {
    if (!hidden) return;
    setReady(undefined);
    setAlone(undefined);
  }, [hidden]);
  const moves = pictures.moving !== undefined && ready === pictures.moving;
  useEffect(() => {
    if (!moves) return undefined;
    // The still one goes a moment later: a picture with holes in it would
    // show it, and before that the moving one may not be painted yet.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setAlone(pictures.moving));
    });
    return () => cancelAnimationFrame(frame);
  }, [moves, pictures.moving]);

  if (!last.current && !pictures.moving) return null;
  return (
    <div className={css.Banner} data-drawn={drawn} data-moves={moves} data-testid="profile-banner">
      {last.current && !(moves && alone === pictures.moving) && (
        <img className={css.Picture} src={last.current} alt="" draggable={false} onLoad={draw} />
      )}
      {pictures.moving && (
        <img
          ref={moving}
          className={css.Picture}
          data-ready={moves}
          src={pictures.moving}
          alt=""
          draggable={false}
          decoding="sync"
          onLoad={({ currentTarget }) => {
            const { src } = currentTarget;
            currentTarget.decode().then(
              () => {
                if (moving.current?.src !== src) return;
                setReady(src);
                draw();
              },
              () => undefined
            );
          }}
        />
      )}
    </div>
  );
}

/**
 * The banner at `banner`, over all of the place it is in. When it changes the
 * last one stays until the next can be drawn; without any there is nothing,
 * nor where pictures wait for a press.
 */
export function BannerPicture({ banner }: { banner: string | undefined }) {
  const [drawn, setDrawn] = useState<string>();
  const held = usePicturesHeld();
  const layers =
    banner === undefined || held
      ? []
      : [...new Set([drawn, banner])].filter((mxc) => mxc !== undefined);
  return layers.map((mxc) => <OneBanner key={mxc} mxc={mxc} onDrawn={setDrawn} />);
}
