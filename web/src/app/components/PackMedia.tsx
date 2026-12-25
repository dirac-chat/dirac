import React, { ImgHTMLAttributes, useEffect, useState } from 'react';
import { useCachedMediaSrc, useReducedMotion } from '../hooks/useCachedMediaSrc';
import type { PackImage } from '../plugins/custom-emoji/types';
import * as css from './PackMedia.css';

export type PackMediaProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  interactive?: boolean;
  /** Shown in something the user opened: asked for whatever the auto-load setting says. */
  asked?: boolean;
  mxc: string;
  info?: PackImage['info'];
  size?: number;
  persist?: boolean;
  roomId?: string;
};
export function PackMedia({
  mxc,
  info,
  size,
  persist,
  roomId,
  alt,
  interactive = true,
  asked,
  ...props
}: PackMediaProps) {
  const [hovered, setHovered] = useState(false);
  const [preview, setPreview] = useState(false);
  const [ready, setReady] = useState<string>();
  const reducedMotion = useReducedMotion();
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const { src, poster, ref, load, error, onError } = useCachedMediaSrc(mxc, {
    info,
    size,
    persist,
    roomId,
    asked,
    previewAnimation: hovered || preview,
  });
  useEffect(() => {
    const button = element?.closest('button');
    if (!button) return undefined;
    const focus = () => setHovered(true);
    const blur = () => setHovered(false);
    button.addEventListener('focus', focus);
    button.addEventListener('blur', blur);
    return () => {
      button.removeEventListener('focus', focus);
      button.removeEventListener('blur', blur);
    };
  }, [element]);
  // The shortcode in colons, once, whether `alt` has them or not.
  const shortcode = alt?.replace(/^:+|:+$/g, '');
  // Told in words beside it, it needs none while it loads, unless they are to be pressed.
  const unnamed = interactive || alt !== '' ? 'View' : '';
  const label = shortcode ? `:${shortcode}:` : unnamed;
  let content = <span className={css.Placeholder}>{label}</span>;
  if (src)
    content = (
      <>
        {poster && poster !== src && (
          <img
            {...props}
            src={poster}
            alt=""
            aria-hidden
            data-pack-poster
            decoding="async"
            style={{ ...props.style, visibility: ready === src ? 'hidden' : undefined }}
          />
        )}
        <img
          {...props}
          src={src}
          alt={alt}
          decoding="async"
          data-mxc={mxc}
          style={
            poster && poster !== src
              ? {
                  ...props.style,
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  opacity: ready === src ? 1 : 0,
                }
              : props.style
          }
          onLoad={(event) => {
            setReady(src);
            props.onLoad?.(event);
          }}
          onError={(event) => {
            onError(src);
            props.onError?.(event);
          }}
        />
      </>
    );
  else if (interactive)
    content = (
      <button
        type="button"
        className={css.Placeholder}
        title={error ? 'Preview unavailable. Load image' : 'Load image'}
        aria-label={`Load ${alt || 'emoji'}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          load();
        }}
      >
        {label}
      </button>
    );
  return (
    <span
      ref={React.useCallback(
        (node: HTMLSpanElement | null) => {
          ref(node);
          setElement(node);
        },
        [ref]
      )}
      className={interactive ? css.Slot : `${css.Slot} ${css.Part}`}
      data-mxc={mxc}
      style={{
        width: props.width ?? props.style?.width,
        height: props.height ?? props.style?.height,
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setHovered(true)}
      onBlur={() => setHovered(false)}
      onContextMenu={(event) => {
        if (!interactive) return;
        if (src && !reducedMotion) return;
        event.preventDefault();
        event.stopPropagation();
        setPreview((value) => !value);
        load();
      }}
    >
      {content}
    </span>
  );
}
