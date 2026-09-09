import { EventType, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { isNotificationEdit } from './matrix';

/** Find the revision before this edit, even if the SDK has already applied it. */
export const getPreviousNotificationContent = (
  room: Room,
  edit: MatrixEvent,
  includeSuperseded = false
): Record<string, unknown> | undefined => {
  const targetId = edit.getRelation()?.event_id;
  if (!targetId || !isNotificationEdit(edit)) return undefined;
  const original = room.findEventById(targetId);
  if (
    !original ||
    original.isRedacted() ||
    original.getType() !== EventType.RoomMessage ||
    original.getSender() !== edit.getSender()
  )
    return undefined;

  const originalContent = original.getOriginalContent<Record<string, unknown>>();
  const replacement = edit.getContent()['m.new_content'];
  if (!replacement || replacement.msgtype !== originalContent.msgtype) return undefined;

  const candidates = room.getUnfilteredTimelineSet().relations.getAllChildEventsForEvent(targetId);
  const applied = original.replacingEvent();
  if (applied) candidates.push(applied);
  const edits = candidates.filter(
    (candidate) =>
      candidate.getId() !== edit.getId() &&
      isNotificationEdit(candidate) &&
      candidate.getSender() === original.getSender() &&
      !candidate.isRedacted()
  );
  // Late/out-of-order edits must not alert for content superseded by a newer edit.
  if (!includeSuperseded && edits.some((candidate) => candidate.getTs() >= edit.getTs()))
    return undefined;
  const previous = edits
    .filter((candidate) => candidate.getTs() < edit.getTs())
    .sort((a, b) => b.getTs() - a.getTs())[0];

  // A bundled replacement may be newer than the history available locally.
  const bundled = original.getServerAggregatedRelation<{
    event_id?: string;
    origin_server_ts?: number;
  }>(RelationType.Replace);
  if (
    bundled?.event_id &&
    !(includeSuperseded && (bundled.origin_server_ts ?? Infinity) >= edit.getTs()) &&
    (!previous ||
      (bundled.event_id !== edit.getId() &&
        (bundled.origin_server_ts ?? Infinity) > previous.getTs()))
  )
    return undefined;

  if (!previous) return originalContent;
  if (previous.getType() !== EventType.RoomMessage) return undefined;
  const content = previous.getContent()['m.new_content'];
  return content &&
    typeof content === 'object' &&
    !Array.isArray(content) &&
    content.msgtype === originalContent.msgtype
    ? content
    : undefined;
};
