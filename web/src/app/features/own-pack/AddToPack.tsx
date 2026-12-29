import React, { FormEvent, useEffect, useMemo, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { Act } from '../../components/act';
import { PackMedia } from '../../components/PackMedia';
import { useAlive } from '../../hooks/useAlive';
import { useMediaClient } from '../../hooks/useMediaClient';
import { usePushNotice } from '../../hooks/useNotice';
import { TextField } from '../preferences/controls';
import { draftOf, freeName, nameOfPicture, nameProblem } from '../preferences/packs/draft';
import { useOwnPack } from '../preferences/packs/useOwnPack';
import { Problem, reasonOf, useAct } from '../preferences/useAct';
import { Near, nearOwn } from './nearOwn';
import { Seen, ownOf } from './ownPictures';
import { useCopyIntoPack } from './useCopyIntoPack';
import { useSeenHidden } from './useSeenHidden';
import * as css from './ownPack.css';
import { PicturesAsked } from '../../state/hooks/picturesHeld';

function Face({ mxc, name }: { mxc: string; name: string }) {
  return (
    <span className={css.One}>
      <PicturesAsked>
        <PackMedia interactive={false} mxc={mxc} size={56} className={css.Face} alt="" />
      </PicturesAsked>
      <Text as="span" size="T200">
        {name}
      </Text>
    </span>
  );
}

function Adding({
  seen,
  pack,
  onDone,
}: {
  seen: Seen;
  pack: ReturnType<typeof useOwnPack>;
  /** Told what it is called now, unless it was given up. */
  onDone: (name?: string) => void;
}) {
  const media = useMediaClient();
  const copy = useCopyIntoPack(pack);
  const adding = useAct();
  const alive = useAlive();
  const pushNotice = usePushNotice();
  const draft = useMemo(() => draftOf(pack.content), [pack.content]);
  const wanted = nameOfPicture(seen.shortcode);
  const [name, setName] = useState(() => freeName(draft, wanted));
  const [near, setNear] = useState<Near[]>([]);
  const { mxc } = seen;
  useEffect(() => {
    const controller = new AbortController();
    nearOwn(media, mxc, draft.pictures, controller.signal).then(
      (found) => !controller.signal.aborted && setNear(found),
      () => undefined
    );
    return () => controller.abort();
  }, [media, mxc, draft]);

  const problem = nameProblem(draft, { id: '', name, image: { url: mxc } });
  const taken = name !== wanted && draft.pictures.some((one) => one.name === wanted);
  const add = async () => {
    try {
      onDone(await copy(seen, name));
    } catch (error) {
      // It goes on once its view is closed, and there is nowhere else to say it.
      if (!alive()) pushNotice(`Couldn’t add :${name}: to your pack. ${reasonOf(error)}`, 'error');
      throw error;
    }
  };
  const submit = (evt: FormEvent) => {
    evt.preventDefault();
    if (!problem) adding.run(add);
  };
  return (
    <form className={css.Panel} onSubmit={submit}>
      <TextField
        label="Name in your pack"
        value={name}
        problem={problem}
        note={taken ? `The name :${wanted}: is already in use.` : undefined}
        disabled={adding.busy}
        onChange={(typed) => setName(nameOfPicture(typed))}
      />
      {near.length > 0 && (
        <div className={css.Near} role="status">
          <Text size="T300">
            {near.some(({ same }) => same)
              ? 'This image is already in your pack.'
              : 'You have a similar image in your pack.'}
          </Text>
          <div className={css.Pair}>
            <Face mxc={mxc} name="Selected" />
            {near.map(({ picture: { id, name: own, image } }) => (
              <Face key={id} mxc={image.url} name={`:${own}:`} />
            ))}
          </div>
        </div>
      )}
      <Problem>{adding.problem}</Problem>
      <div className={css.Buttons}>
        <Act submit tone="Primary" busy={adding.busy} disabled={!!problem}>
          Add
        </Act>
        <Act disabled={adding.busy} onClick={() => onDone()}>
          Cancel
        </Act>
      </div>
    </form>
  );
}

/** Copies an emoji or sticker of somebody else into the user's own pack. */
export function AddToPack({ seen, opened = false }: { seen: Seen; opened?: boolean }) {
  const pack = useOwnPack();
  const hidden = useSeenHidden(seen);
  const [open, setOpen] = useState(opened);
  // Until the homeserver tells of the pack as it is now.
  const [added, setAdded] = useState<string>();
  if (!pack.known || hidden) return null;
  const own = ownOf(pack.content, seen.mxc)?.name ?? added;
  let shown = (
    <Act icon={Icons.Plus} onClick={() => setOpen(true)}>
      Add to your pack
    </Act>
  );
  if (own) {
    const named = own === nameOfPicture(seen.shortcode) ? '' : ` as :${own}:`;
    shown = (
      <span className={css.Kept}>
        <Icon size="100" src={Icons.Check} />
        <Text as="span" size="T300">{`Saved to your pack${named}`}</Text>
      </span>
    );
  } else if (open) {
    shown = (
      <Adding
        seen={seen}
        pack={pack}
        onDone={(name) => {
          setAdded(name);
          setOpen(false);
        }}
      />
    );
  }
  return <div className={css.Place}>{shown}</div>;
}
