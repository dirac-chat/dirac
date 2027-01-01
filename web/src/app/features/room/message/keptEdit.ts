import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { ReactEditor } from 'slate-react';
import { Element, Text, Transforms, type Node, type Descendant, type Editor } from 'slate';
import type { EventItem, TimelineItem } from '../../../../backend/protocol.gen';
import {
  IEditDraft,
  TMsgDraftAtom,
  keepLiveEditDrafts,
  roomIdToEditDraftsAtomFamily,
  signInOfDraft,
} from '../../../state/room/roomInputDrafts';
import { BlockType, getWrittenChildren, isEmptyEditor } from '../../../components/editor';
import { isSignInRetired } from '../../../state/signIns';
import { onUpdateReload } from '../../../state/updateCarry';
import { pageMayEndUnheard } from '../../../host/ways';
import { usePushNotice } from '../../../hooks/useNotice';
import { editedTextOf, getMessageEdit, getMessageEditInitialValue } from './messageEdit';

/** How long after the last key an edit is written down where the page may end unheard. */
const LIVE_EDIT_MS = 100;

const isEditOf = (kept: IEditDraft, item: EventItem): boolean =>
  kept.eventId !== undefined
    ? kept.eventId === item.eventId
    : kept.txnId !== undefined && kept.txnId === item.txnId;

const editOf = (edits: IEditDraft[], item: EventItem): IEditDraft | undefined =>
  edits.find((kept) => isEditOf(kept, item));

/**
 * The message a kept edit is of, among `items`. One that was still on its way
 * may have lost the name it had then: it is the user's newest that says the same.
 */
export const messageOfEdit = (
  kept: IEditDraft,
  items: readonly TimelineItem[]
): EventItem | undefined => {
  const events = items.filter((item): item is TimelineItem & EventItem => item.kind === 'event');
  const named = events.find((item) => isEditOf(kept, item));
  if (named || kept.eventId !== undefined) return named;
  return events.reverse().find((item) => item.isOwn && editedTextOf(item) === kept.before);
};

/** Whether saving `text` would change the message. */
export const changesMessage = (
  account: string,
  item: EventItem,
  text: Descendant[],
  isMarkdown: boolean
): boolean => getMessageEdit(account, item, { children: text }, isMarkdown) !== undefined;

/** Takes an edit out of the drafts; the storage may have given it back as another object. */
export const forgetEdit = (
  store: ReturnType<typeof useStore>,
  draftId: string,
  { eventId, txnId }: IEditDraft
): void => {
  const editsAtom = roomIdToEditDraftsAtomFamily(draftId);
  const others = store
    .get(editsAtom)
    .filter((kept) => kept.eventId !== eventId || kept.txnId !== txnId);
  store.set(editsAtom, others);
  keepLiveEditDrafts(draftId, others);
};

let openEdit: Editor | undefined;
/** A message is being edited in its row, in `editor`, until the result is called. */
export const openEditIn = (editor: Editor): (() => void) => {
  openEdit = editor;
  return () => {
    if (openEdit === editor) openEdit = undefined;
  };
};
/** The message whose edit had the caret as its box last went from a row. */
let wentWithCaret: string | undefined;
/** The box of the message's edit goes from its row, but is still there. */
export const editBoxGoes = (editor: Editor, eventId: string | undefined): void => {
  const box = ReactEditor.toDOMNode(editor, editor);
  wentWithCaret = box.contains(document.activeElement) ? eventId : undefined;
};
/** Whether the message's edit had the caret until its box went, and nothing else has taken it. */
export const caretIsOfEdit = (eventId: string | undefined): boolean => {
  const { activeElement } = document;
  const isFree = !activeElement || activeElement === document.body;
  return isFree && eventId !== undefined && wentWithCaret === eventId;
};
/** Goes into the edit that is open in a row, where the caret was. Says whether one is. */
export const focusOpenEdit = (): boolean => {
  if (!openEdit) return false;
  ReactEditor.focus(openEdit);
  ReactEditor.toDOMNode(openEdit, openEdit).scrollIntoView({ block: 'nearest' });
  return true;
};

/** Gives a kept edit the name its message has now, by which everything after finds it. */
export const renameEdit = (
  store: ReturnType<typeof useStore>,
  draftId: string,
  kept: IEditDraft,
  { eventId, txnId }: EventItem
): void => {
  if (kept.eventId === eventId && kept.txnId === txnId) return;
  forgetEdit(store, draftId, kept);
  const editsAtom = roomIdToEditDraftsAtomFamily(draftId);
  store.set(editsAtom, [...store.get(editsAtom), { ...kept, eventId, txnId }]);
};

// What each message box held when it was opened in its view, or an edit was asked for.
const openedWith = new WeakMap<Editor, Descendant[]>();
export const messageBoxOpened = (editor: Editor): void => {
  openedWith.set(editor, editor.children);
};
/** Whether the message box holds words that were written since it was opened. */
export const writtenSinceOpened = (editor: Editor): boolean =>
  !isEmptyEditor(editor) && openedWith.get(editor) !== editor.children;

const PIECES: ReadonlySet<string> = new Set([
  BlockType.Mention,
  BlockType.Emoticon,
  BlockType.Command,
]);
/** Whether there is anything in it but empty lines. */
const saysSomething = (node: Node): boolean =>
  Text.isText(node)
    ? node.text.trim() !== ''
    : (Element.isElement(node) && PIECES.has(node.type)) || node.children.some(saysSomething);

/**
 * Puts the words of an edit that cannot go on into the message box, `editor`,
 * below what is written there already. `textAtom` is its draft, for a box
 * that is empty or not there. Says whether there were any.
 */
export const wordsToMessageBox = (
  store: ReturnType<typeof useStore>,
  textAtom: TMsgDraftAtom,
  editor: Editor,
  text: Descendant[]
): boolean => {
  if (!text.some(saysSomething)) return false;
  // One that was never shown has not even an empty line.
  if (editor.children.length === 0 || isEmptyEditor(editor)) {
    store.set(textAtom, [...store.get(textAtom), ...text]);
  } else Transforms.insertNodes(editor, text, { at: [editor.children.length], select: false });
  return true;
};

/** Said before an edit replaces one that was made elsewhere since it began. */
export const CHANGED_MEANWHILE =
  'This message changed. Saving will replace the newer version with yours.';

type KeptEditOptions = {
  account: string;
  /** Where the edit is kept: the draft key of the view it was picked in. */
  draftId: string;
  /** The message being edited, while one is. */
  item: EventItem | undefined;
  /** What the edit is written in. */
  editor: Editor;
  isMarkdown: boolean;
  /**
   * The message was changed elsewhere and the user told so. A save that was
   * asked for before, and is not handed over yet, has to stop for it.
   */
  onChangedElsewhere: () => void;
};

/**
 * Keeps an edit under way like a draft: whoever leaves the view, or the app,
 * finds the message open again with the words written so far. `end` says that
 * the edit is over (canceled or saved), and nothing of it is kept. Tells the
 * user when the message is changed elsewhere meanwhile.
 */
export const useKeptEdit = ({
  account,
  draftId,
  item,
  editor,
  isMarkdown,
  onChangedElsewhere,
}: KeptEditOptions) => {
  const store = useStore();
  const pushNotice = usePushNotice();
  const editsAtom = roomIdToEditDraftsAtomFamily(draftId);
  const itemId = item?.id;
  const latest = useRef({ item, isMarkdown, before: '' });
  const ended = useRef(false);
  /** The save handed to the backend, which goes on without the editor. */
  const saving = useRef<object>(undefined);
  /** What was last saved from here: the message showing it is no news. */
  const sent = useRef<Descendant[]>(undefined);
  /** What the box held when the backend had taken it: nothing of that is unfinished. */
  const done = useRef<Descendant[]>(undefined);
  const timer = useRef<number>(undefined);

  /** The kept words of the message, for the editor that opens on it. */
  const keptText = useCallback(
    (of: EventItem): Descendant[] | undefined => editOf(store.get(editsAtom), of)?.text,
    [store, editsAtom]
  );

  const held = useCallback((): IEditDraft | undefined => {
    const { item: edited, isMarkdown: markdown, before } = latest.current;
    const children = getWrittenChildren(editor);
    if (children === done.current) return undefined;
    if (!edited || !changesMessage(account, edited, children, markdown)) return undefined;
    return {
      eventId: edited.eventId,
      txnId: edited.txnId,
      before,
      text: JSON.parse(JSON.stringify(children)) as Descendant[],
    };
  }, [account, editor]);

  const without = useCallback(
    (of: EventItem | undefined): IEditDraft[] =>
      store.get(editsAtom).filter((kept) => !of || !isEditOf(kept, of)),
    [store, editsAtom]
  );

  /** Puts the edit where the timeline finds it when the view is back. */
  const keep = useCallback(
    (edit: IEditDraft | undefined, of: EventItem | undefined) => {
      if (!edit) return;
      // Its sign-in ended: nothing of it is kept.
      if (isSignInRetired(signInOfDraft(draftId))) return;
      if (editsAtom !== roomIdToEditDraftsAtomFamily(draftId)) return;
      store.set(editsAtom, [...without(of), edit]);
    },
    [draftId, editsAtom, store, without]
  );

  useLayoutEffect(() => {
    if (itemId === undefined) return undefined;
    ended.current = false;
    const writeDown = () => {
      const edit = ended.current ? undefined : held();
      const others = without(latest.current.item);
      keepLiveEditDrafts(draftId, edit ? [...others, edit] : others);
    };
    // The browser brought the page back as it was, the edit with it.
    const onPageShow = ({ persisted }: PageTransitionEvent) => {
      if (persisted) keepLiveEditDrafts(draftId, without(latest.current.item));
    };
    const stopCarry = onUpdateReload(() => {
      const edit = ended.current ? undefined : held();
      return edit && { edit: { key: draftId, edit } };
    });
    window.addEventListener('pagehide', writeDown);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      stopCarry();
      window.removeEventListener('pagehide', writeDown);
      window.removeEventListener('pageshow', onPageShow);
      window.clearTimeout(timer.current);
      // A save under way keeps the words itself if it fails (`handOver`).
      if (ended.current || saving.current) {
        keepLiveEditDrafts(draftId, without(latest.current.item));
      } else keep(held(), latest.current.item);
      saving.current = undefined;
    };
  }, [itemId, draftId, held, keep, without]);

  /** Tells of a change that was made elsewhere, once, before a save replaces it. */
  const compare = useCallback(() => {
    const { item: edited, isMarkdown: markdown, before } = latest.current;
    // While a save is under way, the change may be the saved edit itself.
    if (!edited || edited.body.t === 'redacted' || saving.current) return;
    const now = editedTextOf(edited);
    if (now === before) return;
    latest.current.before = now;
    if (ended.current || !edited.eventId) return;
    // No words change no message, but they say the same only as one without any.
    const wordless = !getMessageEditInitialValue(edited, markdown).some(saysSomething);
    const says = (text: Descendant[]) =>
      !changesMessage(account, edited, text, markdown) && (wordless || text.some(saysSomething));
    if (says(editor.children) || (sent.current && says(sent.current))) return;
    pushNotice(CHANGED_MEANWHILE);
    onChangedElsewhere();
  }, [account, editor, pushNotice, onChangedElsewhere]);

  // After the cleanup above, which is of the message edited until now.
  useLayoutEffect(() => {
    const { item: previous, before } = latest.current;
    const begins = !!item && (previous?.id !== item.id || !before);
    if (begins) sent.current = undefined;
    latest.current = { item, isMarkdown, before: begins ? editedTextOf(item) : before };
    compare();
  }, [item, isMarkdown, compare]);

  /** Writes the edit down as it is now, beside the others of its view. */
  const writeLive = useCallback(() => {
    const edit = held();
    const others = without(latest.current.item);
    keepLiveEditDrafts(draftId, edit ? [...others, edit] : others);
  }, [draftId, held, without]);

  // The editor has the words now, whichever effect gave them to it.
  useEffect(() => {
    const edited = latest.current.item;
    if (itemId === undefined || !edited) return;
    if (!editOf(store.get(editsAtom), edited)) return;
    store.set(editsAtom, without(edited));
    // That took them out of the storage, too: the page may end before a key.
    if (pageMayEndUnheard()) writeLive();
  }, [itemId, store, editsAtom, without, writeLive]);

  /** The words changed. */
  const changed = useCallback(() => {
    if (!pageMayEndUnheard() || latest.current.item === undefined) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(writeLive, LIVE_EDIT_MS);
  }, [writeLive]);

  /**
   * The backend has taken `text`, though the message may not show it yet, as
   * when it goes out later. Only what is written after that is kept.
   */
  const taken = useCallback(
    (text: Descendant[]) => {
      done.current = text;
      sent.current = text;
      window.clearTimeout(timer.current);
      writeLive();
    },
    [writeLive]
  );

  const end = useCallback(() => {
    ended.current = true;
  }, []);

  /**
   * The edit was handed to the backend. The result says how that went: the
   * words of one that failed after the view was left are kept after all.
   */
  const handOver = useCallback((): ((failed: boolean) => void) => {
    const save = {};
    const edit = held();
    const { item: edited } = latest.current;
    saving.current = save;
    sent.current = edit?.text;
    return (failed) => {
      if (saving.current !== save) {
        if (failed) keep(edit, edited);
        return;
      }
      saving.current = undefined;
      // One that failed may have been taken all the same, its answer lost: `sent` stays.
      if (failed) compare();
      else if (latest.current.item) latest.current.before = editedTextOf(latest.current.item);
    };
  }, [held, keep, compare]);

  return { keptText, changed, taken, end, handOver };
};
