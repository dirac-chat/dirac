import React, { ImgHTMLAttributes, useEffect, useState } from 'react';
import { useCachedMediaSrc, useReducedMotion } from '../hooks/useCachedMediaSrc';
import type { PackImage } from '../plugins/custom-emoji/types';
import * as css from './PackMedia.css';

export type PackMediaProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  interactive?: boolean;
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
  ...props
}: PackMediaProps) {
  const [hovered, setHovered] = useState(false);
  const [preview, setPreview] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string>();
  const reducedMotion = useReducedMotion();
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const { src, ref, load, error } = useCachedMediaSrc(mxc, {
    info,
    size,
    persist,
    roomId,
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
  let content = <span className={css.Placeholder}>{alt ? `:${alt}:` : 'View'}</span>;
  if (src && src !== failedSrc)
    content = (
      <img
        {...props}
        src={src}
        alt={alt}
        decoding="async"
        data-mxc={mxc}
        onError={(event) => {
          setFailedSrc(src);
          props.onError?.(event);
        }}
      />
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
        {alt ? `:${alt}:` : 'View'}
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
      className={css.Slot}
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
