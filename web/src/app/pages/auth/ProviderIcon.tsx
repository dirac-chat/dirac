import React, { useEffect, useState } from 'react';
import { AvatarFallback, AvatarImage, Text } from 'folds';
import { receivedImage } from '../../utils/media/receivedMedia';
import { useObjectUrl } from '../../utils/media/objectUrls';
import { nameInitials } from '../../utils/common';

/** The largest icon loaded: they are small thumbnails. */
const MAX_BYTES = 1024 * 1024;

type ProviderIconProps = {
  src: string;
  name: string;
  title?: string;
};
/**
 * The icon a homeserver gives a sign-in provider: shown once it is known to
 * be a picture, and the first letter of the provider's name until then.
 */
export function ProviderIcon({ src, name, title }: ProviderIconProps) {
  const [icon, setIcon] = useState<{ src: string; blob: Blob }>();
  useEffect(() => {
    const stop = new AbortController();
    (async () => {
      const response = await fetch(src, { signal: stop.signal, credentials: 'omit' });
      if (!response.ok) return;
      if (Number(response.headers.get('Content-Length')) > MAX_BYTES) return;
      const blob = await receivedImage(await response.blob());
      if (!stop.signal.aborted) setIcon({ src, blob });
    })().catch(() => undefined);
    return () => stop.abort();
  }, [src]);
  const url = useObjectUrl(icon?.src === src ? icon.blob : undefined);

  if (url) return <AvatarImage src={url} alt={name} title={title} />;
  return (
    <AvatarFallback title={title}>
      <Text as="span" size="H6">
        {nameInitials(name)}
      </Text>
    </AvatarFallback>
  );
}
