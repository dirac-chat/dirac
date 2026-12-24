import { useCallback, useState } from 'react';
import { useAskUploadLimit } from '../../hooks/useAskUploadLimit';
import { usePackUploadClient } from '../../hooks/usePackClient';
import { downloadMedia, mxcUrlToHttp } from '../../utils/matrix';
import { preparePackMedia } from '../../utils/media/preparePackMedia';
import { PackUploadSession } from '../../utils/media/uploadPackMedia';
import { draftOf, usageOf } from '../preferences/packs/draft';
import type { useOwnPack } from '../preferences/packs/useOwnPack';
import { COPIED_FROM, Seen, ownOf, withImage } from './ownPictures';

// A pack is written as a whole: of two pictures added at once, the second is
// added to a pack that has the first.
let last: Promise<unknown> = Promise.resolve();
const inTurn = <Done>(write: () => Promise<Done>): Promise<Done> => {
  const turn = last.then(write);
  last = turn.catch(() => undefined);
  return turn;
};

/**
 * Copies a picture to the user's own homeserver and into their pack, as the
 * pack's page does with a file: made smaller where that helps, animated where
 * it was, and added to what the pack is at that moment. Tells its name there.
 */
export const useCopyIntoPack = ({
  place,
  content,
}: Pick<ReturnType<typeof useOwnPack>, 'place' | 'content'>) => {
  const client = usePackUploadClient();
  const askLimit = useAskUploadLimit();
  const [session] = useState(() => new PackUploadSession());
  return useCallback(
    async ({ mxc, shortcode, body = shortcode, kind }: Seen, name: string): Promise<string> => {
      const url = mxcUrlToHttp(client.media, mxc, true);
      if (!url) throw new Error('This picture is not on a homeserver.');
      const usage = usageOf(kind);
      // What a sticker showed is more than its name can hold.
      const said = body && body !== name ? { body } : {};
      const told = { ...said, usage, [COPIED_FROM]: mxc };
      // Nothing is uploaded for a pack that has no room for it.
      withImage(content, name, { url: mxc, ...told });
      const controller = new AbortController();
      const blob = await downloadMedia(url);
      const prepared = await preparePackMedia(new File([blob], name, { type: blob.type }), {
        usage,
        optimize: true,
        signal: controller.signal,
      });
      const image = await session.upload(client, prepared, {
        controller,
        authentication: true,
        maxBytes: await askLimit(),
      });
      return inTurn(async () => {
        // Another device may have changed it meanwhile.
        const now = (await place.read()) ?? {};
        const there = ownOf(now, mxc);
        if (there) return there.name;
        if (draftOf(now).pictures.some((one) => one.name === name)) {
          throw new Error(`:${name}: is in your pack already. Choose another name.`);
        }
        await place.write(withImage(now, name, { ...image, ...told }));
        return name;
      });
    },
    [client, session, askLimit, place, content]
  );
};
