import { createStore } from 'jotai';
import {
  AccountDataEvent,
  DiracRoomNotificationOverrideContent,
  DiracRoomNotificationsContent,
} from '../../types/matrix/accountData';
import { RoomNotificationOverride, RoomNotificationOverrides } from '../notifications/types';
import {
  RoomNotificationOverridesAtom,
  hasStoredRoomNotificationOverrides,
  sameRoomNotificationOverrides,
  sanitizeRoomNotificationOverrides,
} from './roomNotificationOverrides';
import { AccountDataMirrorConfig, AccountDataSource } from './accountDataMirror';
import { changedInOtherTab } from './utils/atomWithLocalStorage';

/** Feature key: names the joined marker and the join prompt's entry. */
export const ROOM_NOTIFICATION_SYNC_FEATURE = 'roomNotifications';

export const EMPTY_ROOM_NOTIFICATION_OVERRIDES: RoomNotificationOverrides = {};

/** A push rule as `m.push_rules` carries it: only what a mute is told by. */
export type PushRule = {
  rule_id: string;
  enabled?: boolean;
  actions?: unknown[];
  conditions?: Array<{ kind?: string; key?: string; pattern?: string }>;
};

type PushRulesContent = { global?: { override?: unknown } };

/**
 * Mutes or unmutes a room on the account, with the standard `override` rule
 * (`notifications.muteRoom`); an unmute deletes only a mute-shaped rule.
 */
export type SetRoomMuted = (roomId: string, muted: boolean) => Promise<void>;

// The sync reader below is the only thing in dirac that interprets a push
// rule at all.
/**
 * Whether an `override` rule is the mute of the room it is named after. The
 * backend reads a mute the same way before it deletes one (`is_mute` in
 * `notifications.rs`); the two must agree, or an unmute here leaves the room
 * muted there. A mute is:
 *
 * - enabled (a disabled rule silences nothing);
 * - exactly one condition, `event_match` on `room_id` with the rule's own ID:
 *   a rule that also matches on something else silences only part of the
 *   room, and one that matches on something else entirely (a msgtype, a
 *   sender) is somebody's hand-written rule, not a mute. Adopting it would
 *   mute a room nobody muted, and deleting it on unmute would throw it away;
 * - no action that notifies. No actions (current spec), `dont_notify`
 *   (deprecated) and missing actions all qualify.
 */
export const isMutedRule = (rule: PushRule): boolean => {
  if (rule.enabled === false) return false;
  const actions = Array.isArray(rule.actions) ? rule.actions : [];
  if (actions.some((action) => action === 'notify' || action === 'coalesce')) return false;
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  const condition = conditions[0];
  return (
    conditions.length === 1 &&
    condition?.kind === 'event_match' &&
    condition.key === 'room_id' &&
    condition.pattern === rule.rule_id
  );
};

export const findMutedRule = (overrideRules: PushRule[], roomId: string): PushRule | undefined =>
  overrideRules.find((rule) => rule.rule_id === roomId && isMutedRule(rule));

const getOverrideRules = (source: AccountDataSource): PushRule[] => {
  const content = source.get(AccountDataEvent.PushRules) as PushRulesContent | undefined;
  const rules = content?.global?.override;
  return Array.isArray(rules)
    ? rules.filter(
        (rule): rule is PushRule =>
          typeof rule === 'object' && rule !== null && typeof rule.rule_id === 'string'
      )
    : [];
};

/**
 * The account's muted-room set: every `override` rule whose ID is a room ID and
 * whose shape is the mute Element and Cinny write.
 *
 * The room-ID test matters because the server's own defaults live in the same
 * kind and some of them (`.m.rule.suppress_notices`) are mute-shaped; only a
 * rule keyed by a room ID is by convention that room's mute. Nothing else in
 * the push rule tree is interpreted — a `room`-kind rule Element wrote for
 * "all messages" or "mentions only" has no counterpart in the four-level model.
 */
export const readMutedRoomIds = (source: AccountDataSource): Set<string> =>
  new Set(
    getOverrideRules(source)
      .filter((rule) => rule.rule_id.startsWith('!') && isMutedRule(rule))
      .map((rule) => rule.rule_id)
  );

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Wire → local. The dirac event carries the three dirac-only controls; `muted`
 * comes from the account's mute rules, so the two sources are composed here and
 * the result is sanitized in one pass — unknown levels and non-object rooms are
 * dropped by `sanitizeRoomNotificationOverrides`, which is the single place
 * that decides what a valid override looks like.
 */
export const fromContent = (
  content: DiracRoomNotificationsContent | undefined,
  mutedRoomIds: Iterable<string>
): RoomNotificationOverrides => {
  const draft: Record<string, unknown> = {};
  const rooms = content?.rooms;

  if (isPlainObject(rooms)) {
    Object.keys(rooms).forEach((roomId) => {
      const wire = rooms[roomId] as unknown;
      if (!isPlainObject(wire)) {
        // Left as it is: the sanitizer drops it, and so would we.
        draft[roomId] = wire;
        return;
      }
      draft[roomId] = {
        regularMessages: wire.regular,
        specialMessages: wire.special,
        suppressAtRoom: wire.suppress_at_room,
      };
    });
  }

  Array.from(mutedRoomIds).forEach((roomId) => {
    const existing = draft[roomId];
    draft[roomId] = { ...(isPlainObject(existing) ? existing : {}), muted: true };
  });

  return sanitizeRoomNotificationOverrides(draft);
};

/**
 * Local → wire, spreading the existing remote content so a top-level field a
 * newer client added survives a push from an older one (same rule as
 * `usePinnedRooms`). `muted` is never written here: a room that is only muted
 * carries nothing and is simply absent from `rooms`.
 */
export const toContent = (
  local: RoomNotificationOverrides,
  remote: DiracRoomNotificationsContent | undefined
): DiracRoomNotificationsContent => {
  const rooms: Record<string, DiracRoomNotificationOverrideContent> = {};

  Object.keys(local).forEach((roomId) => {
    const override = local[roomId];
    const wire: DiracRoomNotificationOverrideContent = {};
    if (override.regularMessages) wire.regular = override.regularMessages;
    if (override.specialMessages) wire.special = override.specialMessages;
    if (override.suppressAtRoom === true) wire.suppress_at_room = true;
    if (Object.keys(wire).length > 0) rooms[roomId] = wire;
  });

  return { ...(remote ?? {}), rooms };
};

/**
 * The picture minus mute — exactly what the dirac event carries. Rooms left
 * with nothing are dropped, because a mute-only room is absent from `rooms`.
 */
const diracSlice = (overrides: RoomNotificationOverrides): RoomNotificationOverrides => {
  const slice: RoomNotificationOverrides = {};
  Object.keys(overrides).forEach((roomId) => {
    const { regularMessages, specialMessages, suppressAtRoom } = overrides[roomId];
    const rest: RoomNotificationOverride = {};
    if (regularMessages !== undefined) rest.regularMessages = regularMessages;
    if (specialMessages !== undefined) rest.specialMessages = specialMessages;
    if (suppressAtRoom !== undefined) rest.suppressAtRoom = suppressAtRoom;
    if (Object.keys(rest).length > 0) slice[roomId] = rest;
  });
  return slice;
};

const mutedRoomIdsOf = (overrides: RoomNotificationOverrides): Set<string> =>
  new Set(Object.keys(overrides).filter((roomId) => overrides[roomId].muted === true));

/**
 * Compose the account's picture out of its two sources. `undefined` — "the
 * account has never been seeded" — needs BOTH to be absent: a mute made from
 * Element with no dirac event yet is account state in its own right and must
 * not be clobbered by a seeding push.
 *
 * `joined` — the mirror's own marker, handed down by the engine — is the
 * exception, and it is why this feature's reader takes one at all. A room that
 * is only muted writes no dirac event (mute travels as the rule), so an account
 * whose only customization is one mute goes back to having neither source the
 * moment that mute is removed, from Element say. Read as "never seeded" that
 * would freeze the stale mute on this device and re-push the rule on the next
 * start; read as "seeded and empty", which is what it is once this device has
 * reconciled at least once, the unmute is simply adopted.
 *
 * The price: for this feature the startup table's "remote absent → push local"
 * row is unreachable once joined, because an account with neither source now
 * reads as an empty picture rather than an absent one. A first override made
 * while offline, on an account that has neither source, is not lost by that:
 * the mirror has it on record as unsent (docs/notifications.md, Reconcile
 * rules).
 */
export const readRemoteOverrides = (
  source: AccountDataSource,
  joined = false
): RoomNotificationOverrides | undefined => {
  const content = source.get(AccountDataEvent.DiracRoomNotifications) as
    | DiracRoomNotificationsContent
    | undefined;
  const mutedRoomIds = readMutedRoomIds(source);
  if (!content && mutedRoomIds.size === 0 && !joined) return undefined;

  return fromContent(content, mutedRoomIds);
};

/**
 * Run the requests in order and let every one of them be attempted even if an
 * earlier one failed — a half-applied diff is recomputed and retried on the
 * next push, but only if the whole thing is reported as failed, which is also
 * what lets `join('local')` show the error and keep the switch where it was.
 * One room's rule failing must not cost the other rooms, and neither must the
 * account data write: they are independent halves of the same diff.
 */
const runSequentially = async (tasks: Array<() => Promise<unknown>>): Promise<void> => {
  let failed = false;

  await tasks.reduce(
    (chain, task) =>
      chain.then(() =>
        task().then(
          () => undefined,
          () => {
            failed = true;
          }
        )
      ),
    Promise.resolve()
  );

  if (failed) throw new Error('Some room notification settings could not be written.');
};

/**
 * Write the difference up to the account: one `setAccountData` for the three
 * dirac-only controls, then one push rule request per room whose mute state
 * differs. The two halves are independent — the event is skipped when that
 * slice already agrees, and the rules are diffed against the account's mute set
 * rather than rewritten wholesale.
 */
export const pushRemoteOverrides = async (
  source: AccountDataSource,
  setRoomMuted: SetRoomMuted,
  local: RoomNotificationOverrides,
  remote: RoomNotificationOverrides | undefined
): Promise<void> => {
  const remoteContent = source.get(AccountDataEvent.DiracRoomNotifications) as
    | DiracRoomNotificationsContent
    | undefined;

  const localSlice = diracSlice(local);
  const remoteSlice = remote === undefined ? {} : diracSlice(remote);
  const writeContent = sameRoomNotificationOverrides(localSlice, remoteSlice)
    ? []
    : [() => source.set(AccountDataEvent.DiracRoomNotifications, toContent(local, remoteContent))];

  const localMuted = mutedRoomIdsOf(local);
  const remoteMuted = remote === undefined ? new Set<string>() : mutedRoomIdsOf(remote);
  const overrideRules = getOverrideRules(source);

  // A mute is a PUT, so it also replaces a stray non-mute override rule with
  // the same ID; acceptable, since that ID is by convention the room's mute.
  const mute = Array.from(localMuted)
    .filter((roomId) => !remoteMuted.has(roomId))
    .map((roomId) => () => setRoomMuted(roomId, true));

  const unmute = Array.from(remoteMuted)
    .filter((roomId) => !localMuted.has(roomId) && findMutedRule(overrideRules, roomId))
    .map((roomId) => () => setRoomMuted(roomId, false));

  // Account data first, then the rules, so the cheap common case (no mute
  // moved) is one request and the ordering a reader sees stays predictable.
  await runSequentially([...writeContent, ...mute, ...unmute]);
};

const CONTROLS = ['regularMessages', 'specialMessages', 'suppressAtRoom', 'muted'] as const;

/** `remote` with each control of each room that was changed since `base`. */
export const mergeOverrides = (
  base: RoomNotificationOverrides,
  local: RoomNotificationOverrides,
  remote: RoomNotificationOverrides
): RoomNotificationOverrides => {
  const rooms = new Set([base, local, remote].flatMap((overrides) => Object.keys(overrides)));
  const merged = Array.from(rooms, (roomId) => {
    const [had, has, theirs] = [base, local, remote].map(
      (overrides): RoomNotificationOverride => overrides[roomId] ?? {}
    );
    const changed = CONTROLS.filter((control) => has[control] !== had[control]);
    const mine = changed.map((control) => [control, has[control]]);
    return [roomId, { ...theirs, ...Object.fromEntries(mine) }] as const;
  });
  // Without what went back to its default.
  return sanitizeRoomNotificationOverrides(Object.fromEntries(merged));
};

type JotaiStore = ReturnType<typeof createStore>;

type RoomNotificationMirrorConfigProps = {
  setRoomMuted: SetRoomMuted;
  userId: string;
  store: JotaiStore;
  overridesAtom: RoomNotificationOverridesAtom;
  setSyncEnabled: (enabled: boolean) => void;
};

/**
 * The room-notification half of the account data mirror: the per-room
 * overrides map, carried in `chat.dirac.room_notifications` for the three
 * dirac-only controls and in the standard Matrix mute push rule for `Mute
 * Room`. Two remote sources, one picture — which is why `remoteEventTypes`
 * lists `m.push_rules` as well, and why a mute made in Element arrives here as
 * an ordinary adoption.
 *
 * React-free so the mirror's decision table can be driven against a fake
 * source in tests; `state/hooks/roomNotificationSync.tsx` wires it up.
 */
export const makeRoomNotificationMirrorConfig = ({
  setRoomMuted,
  userId,
  store,
  overridesAtom,
  setSyncEnabled,
}: RoomNotificationMirrorConfigProps): AccountDataMirrorConfig<RoomNotificationOverrides> => ({
  feature: ROOM_NOTIFICATION_SYNC_FEATURE,
  userId,
  remoteEventTypes: [AccountDataEvent.DiracRoomNotifications, AccountDataEvent.PushRules],
  empty: EMPTY_ROOM_NOTIFICATION_OVERRIDES,
  local: {
    read: () => store.get(overridesAtom),
    write: (overrides) => store.set(overridesAtom, { type: 'SET_SYNCED', overrides }),
    subscribe: (listener) =>
      store.sub(overridesAtom, () =>
        listener(changedInOtherTab() && !hasStoredRoomNotificationOverrides(userId))
      ),
  },
  readRemote: (source, joined) => readRemoteOverrides(source, joined),
  pushRemote: (source, local, remote) => pushRemoteOverrides(source, setRoomMuted, local, remote),
  merge: mergeOverrides,
  restore: sanitizeRoomNotificationOverrides,
  equals: sameRoomNotificationOverrides,
  isEmpty: (overrides) => Object.keys(overrides).length === 0,
  // A mute-only room counts: it is a customization the prompts have to account
  // for even though it carries nothing in the dirac event.
  count: (overrides) => Object.keys(overrides).length,
  setSyncEnabled,
});
