import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import { usePackUploadClient } from '../../../hooks/usePackClient';
import { bytesToSize } from '../../../utils/common';
import { downloadMedia, mxcUrlToHttp } from '../../../utils/matrix';
import { getFileNameWithoutExt } from '../../../utils/mimeTypes';
import { mergePackMediaInfo } from '../../../utils/media/mergePackMediaInfo';
import {
  assertPackEventSize,
  mergePackChanges,
  packContentEqual,
} from '../../../utils/media/mergePackChanges';
import { PreparedPackMedia, preparePackMedia } from '../../../utils/media/preparePackMedia';
import { PackUploadSession } from '../../../utils/media/uploadPackMedia';
import { getPackMedia, putPackMedia } from '../../../utils/pack-media-store';
import { useAskUploadLimit } from '../../../hooks/useAskUploadLimit';
import { useAct } from '../useAct';
import {
  PackDraft,
  Picture,
  contentOf,
  draftOf,
  isChanged,
  kindOf,
  nameProblem,
  usageOf,
  withAdded,
  withPicture,
} from './draft';
import { asSentence, failedBecause, keptBecause } from './reasons';

/** A file on its way into a pack. */
export type Upload = {
  id: string;
  name: string;
  /** What is being done with it. */
  step: string;
  problem?: string;
  /** Goes on where it failed. */
  retry: () => void;
  cancel: () => void;
};

type Editing = {
  /** What is changed and not saved. */
  draft?: PackDraft;
  /** What was saved last, shown until something newer than `over` is told. */
  saved?: { content: PackContent; over: PackContent };
  uploads: Upload[];
};

const NOTHING: Editing = { uploads: [] };

/**
 * What is being changed of each pack, by account and pack. It outlives the
 * page: leaving loses no change, and what is being uploaded goes on.
 */
const editingsAtom = atom<Record<string, Editing>>({});

export const packKey = (account: string, room?: string, stateKey = ''): string =>
  JSON.stringify(room === undefined ? [account] : [account, room, stateKey]);

/** Whether a pack has changes that are not saved. */
export const useUnsavedPacks = (): ((key: string) => boolean) => {
  const editings = useAtomValue(editingsAtom);
  return (key) => {
    const { draft, uploads } = editings[key] ?? NOTHING;
    return !!draft || uploads.length > 0;
  };
};

const outcomeOf = ({ outcome, originalSize, file, reason }: PreparedPackMedia): string => {
  if (outcome === 'optimized') {
    return `File size reduced from ${bytesToSize(originalSize)} to ${bytesToSize(file.size)}`;
  }
  if (outcome === 'efficient') return 'Compression wouldn’t save much space';
  return reason ? `Skipped compression — ${keptBecause(reason)}` : 'Skipped compression';
};

/** Its message is for the user. */
class Failure extends Error {}

/** What came of compressing `total` pictures. */
const resultOf = (total: number, changed: number, failed: number): string => {
  const said: string[] = [];
  if (changed > 0)
    said.push(total === 1 ? 'Picture updated.' : `Updated ${changed} of ${total} pictures.`);
  if (failed > 0) {
    if (total === 1) said.push('Couldn’t process this picture.');
    else said.push(`Couldn’t process ${failed} ${failed === 1 ? 'picture' : 'pictures'}.`);
  }
  if (changed > 0) said.push(`Save to use the new ${changed === 1 ? 'file' : 'files'}.`);
  return said.length > 0 ? said.join(' ') : 'No files changed.';
};

/** How a pack is read and written where it is kept. */
export type PackPlace = {
  /** The pack as the homeserver has it now, asked for before it is changed. */
  read: () => Promise<PackContent | undefined>;
  write: (content: PackContent) => Promise<unknown>;
};

export const usePackEditing = (key: string, content: PackContent, place: PackPlace) => {
  const editing = useAtomValue(editingsAtom)[key] ?? NOTHING;
  const setEditings = useSetAtom(editingsAtom);
  const client = usePackUploadClient();
  const askLimit = useAskUploadLimit();
  const saving = useAct();
  const [session] = useState(() => new PackUploadSession());

  const { saved } = editing;
  const kept = useMemo(
    () => (saved && packContentEqual(saved.over, content) ? saved.content : content),
    [saved, content]
  );
  const untouched = useMemo(() => draftOf(kept), [kept]);
  const draft = editing.draft ?? untouched;
  const latest = useRef({ untouched, draft });
  latest.current = { untouched, draft };

  const update = useCallback(
    (next: (now: Editing) => Editing) =>
      setEditings((all) => {
        const now = next(all[key] ?? NOTHING);
        if (now.draft || now.saved || now.uploads.length > 0) return { ...all, [key]: now };
        return Object.fromEntries(Object.entries(all).filter(([other]) => other !== key));
      }),
    [setEditings, key]
  );

  useEffect(() => {
    if (saved && kept !== saved.content) update((now) => ({ ...now, saved: undefined }));
  }, [saved, kept, update]);

  const { clear } = saving;
  const change = useCallback(
    (next: (now: PackDraft) => PackDraft) => {
      clear();
      update((now) => {
        const changed = next(now.draft ?? latest.current.untouched);
        return { ...now, draft: isChanged(changed) ? changed : undefined };
      });
    },
    [update, clear]
  );
  const changePicture = useCallback(
    (id: string, next: (picture: Picture) => Picture) =>
      change((now) => withPicture(now, id, next)),
    [change]
  );

  const upload = useCallback(
    (file: File) => {
      const id = crypto.randomUUID();
      const controller = new AbortController();
      const { signal } = controller;
      let prepared: PreparedPackMedia | undefined;
      const tell = (told_: Partial<Upload>) =>
        update((now) => ({
          ...now,
          uploads: now.uploads.map((one) => (one.id === id ? { ...one, ...told_ } : one)),
        }));
      const drop = () =>
        update((now) => ({ ...now, uploads: now.uploads.filter((one) => one.id !== id) }));
      const run = async () => {
        tell({ step: 'Preparing…', problem: undefined });
        try {
          prepared ??= await preparePackMedia(file, {
            usage: usageOf(kindOf(latest.current.draft.meta.usage) ?? 'both'),
            optimize: true,
            signal,
          });
          tell({ step: 'Uploading…' });
          const image = await session.upload(client, prepared, {
            controller,
            authentication: true,
            maxBytes: await askLimit(),
          });
          signal.throwIfAborted();
          const outcome = outcomeOf(prepared);
          drop();
          change((now) =>
            withAdded(now, { id, name: getFileNameWithoutExt(file.name), image, outcome })
          );
        } catch (error) {
          if (!signal.aborted) tell({ problem: asSentence(failedBecause('upload', error)) });
        }
      };
      const cancel = () => {
        controller.abort();
        drop();
      };
      update((now) => ({
        ...now,
        uploads: [...now.uploads, { id, name: file.name, step: 'Waiting…', retry: run, cancel }],
      }));
      run();
    },
    [update, change, client, session, askLimit]
  );

  // Compressing pictures that are in the pack already.
  const shrinking = useRef<AbortController>(undefined);
  const [shrunk, setShrunk] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Of those whose file stays: the draft goes when nothing in it is changed.
  const [unchanged, setUnchanged] = useState<Record<string, string>>({});
  useEffect(() => () => shrinking.current?.abort(), []);
  const shrink = useCallback(
    async (pictures: Picture[]) => {
      if (shrinking.current) return;
      const controller = new AbortController();
      const { signal } = controller;
      shrinking.current = controller;
      setBusy(true);
      setUnchanged({});
      const packUsage = kindOf(latest.current.draft.meta.usage) ?? 'both';
      let changed = 0;
      const failedAs = (why: string) => {
        signal.throwIfAborted();
        return new Failure(why);
      };
      const one = async ({ id, name, image }: Picture) => {
        const url = mxcUrlToHttp(client.media, image.url, true);
        if (!url) throw new Failure('the picture’s address is invalid');
        const blob =
          (await getPackMedia(image.url)) ??
          (await downloadMedia(url, undefined, signal).catch((error) => {
            throw failedAs(failedBecause('download', error));
          }));
        signal.throwIfAborted();
        await putPackMedia(image.url, blob);
        const file = new File([blob], name, { type: blob.type || image.info?.mimetype });
        const prepared = await preparePackMedia(file, {
          usage: usageOf(kindOf(image.usage) ?? packUsage),
          optimize: true,
          signal,
        });
        if (prepared.file === file) {
          setUnchanged((all) => ({ ...all, [id]: outcomeOf(prepared) }));
          return;
        }
        const uploaded = await session
          .upload(client, prepared, {
            controller,
            authentication: true,
            maxBytes: await askLimit(),
          })
          .catch((error) => {
            throw failedAs(failedBecause('upload', error));
          });
        signal.throwIfAborted();
        changed += 1;
        changePicture(id, (now) => ({
          ...now,
          outcome: outcomeOf(prepared),
          image: {
            ...now.image,
            url: uploaded.url,
            info: mergePackMediaInfo(now.image.info, uploaded.info, false),
          },
        }));
      };
      let failed = 0;
      const wanted = pictures.filter((picture) => !picture.removed);
      try {
        for (let index = 0; index < wanted.length; index += 1) {
          setShrunk(`Compressing picture ${index + 1} of ${wanted.length}…`);
          try {
            // eslint-disable-next-line no-await-in-loop
            await one(wanted[index]);
          } catch (error) {
            signal.throwIfAborted();
            failed += 1;
            const { id } = wanted[index];
            // Anything else is no reason a user can do something with.
            const why = error instanceof Failure ? ` — ${error.message}` : '';
            const problem = `Couldn’t process this picture${why}`;
            setUnchanged((all) => ({ ...all, [id]: problem }));
          }
        }
        setShrunk(resultOf(wanted.length, changed, failed));
      } catch {
        setShrunk(undefined);
      } finally {
        shrinking.current = undefined;
        setBusy(false);
      }
    },
    [client, session, askLimit, changePicture]
  );

  const forgetResults = useCallback(() => {
    setShrunk(undefined);
    setUnchanged({});
  }, []);
  const save = () =>
    saving.run(async () => {
      const current = (await place.read()) ?? {};
      const merged = mergePackChanges(draft.base, contentOf(draft), current);
      assertPackEventSize(merged);
      await place.write(merged);
      update((now) => ({ ...now, draft: undefined, saved: { content: merged, over: content } }));
      forgetResults();
    });
  const discard = useCallback(() => {
    clear();
    forgetResults();
    update((now) => {
      now.uploads.forEach((one) => one.cancel());
      return { ...now, draft: undefined, uploads: [] };
    });
  }, [clear, update, forgetResults]);

  const problems = draft.pictures.filter((one) => !one.removed && nameProblem(draft, one));
  let held: string | undefined;
  if (problems.length > 0) held = 'A name has to be changed first.';
  if (editing.uploads.some((one) => one.problem)) held = 'Some pictures were not uploaded.';
  else if (editing.uploads.length > 0) held = 'Pictures are still being uploaded.';
  if (busy) {
    held = 'Compression is still running. You can stop it and save the changes so far.';
  }

  return {
    draft,
    changed: !!editing.draft || editing.uploads.length > 0,
    /** Why it cannot be saved just now. */
    held,
    uploads: editing.uploads,
    change,
    changePicture,
    upload,
    shrink,
    /** How far compressing pictures is, or what came of it. */
    shrunk,
    /** Why a picture's file stayed as it was, by the picture's ID. */
    unchanged,
    shrinking: busy,
    stopShrinking: () => shrinking.current?.abort(),
    save,
    saving,
    discard,
  };
};

export type PackEditing = ReturnType<typeof usePackEditing>;
