/* eslint-disable no-restricted-syntax, no-continue */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { EventTimeline, MatrixEvent, MatrixClient, Poll, PollEvent, Room } from 'matrix-js-sdk';
import {
  M_POLL_START,
  M_POLL_RESPONSE,
  M_POLL_END,
  M_POLL_KIND_UNDISCLOSED,
  PollStartSubtype,
} from 'matrix-js-sdk/lib/@types/polls';
import { M_TEXT } from 'matrix-js-sdk/lib/@types/extensible_events';
import { Box, Text, color, config } from 'folds';
import { getMemberDisplayName } from '../../utils/room';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import { PollCreateDialog } from '../poll-create/PollCreateDialog';

function getTextFromContent(content: Record<string, unknown>): string {
  return (
    (content[M_TEXT.name] as string) ||
    (content[M_TEXT.altName] as string) ||
    (content.body as string) ||
    ''
  );
}

type VoteTally = Map<string, Set<string>>; // answerId -> set of userIds

function tallyVotes(
  responses: MatrixEvent[],
  validAnswerIds: Set<string>,
  maxSelections: number,
  endTs?: number
): VoteTally {
  const sorted = [...responses].sort((a, b) => a.getTs() - b.getTs());
  const userVotes = new Map<string, string[]>();

  for (const evt of sorted) {
    const sender = evt.getSender();
    if (!sender) continue;
    if (endTs && evt.getTs() > endTs) continue;

    const responseData =
      (evt.getContent()[M_POLL_RESPONSE.name] as { answers?: string[] }) ||
      (evt.getContent()[M_POLL_RESPONSE.altName] as { answers?: string[] });
    if (!responseData?.answers) continue;

    const validVotes = responseData.answers
      .filter((id) => validAnswerIds.has(id))
      .slice(0, maxSelections);
    userVotes.set(sender, validVotes);
  }

  const tally: VoteTally = new Map();
  for (const [userId, answerIds] of userVotes) {
    for (const answerId of answerIds) {
      if (!tally.has(answerId)) tally.set(answerId, new Set());
      tally.get(answerId)!.add(userId);
    }
  }
  return tally;
}

function countVoters(tally: VoteTally): number {
  const counted = new Set<string>();
  for (const [, users] of tally) {
    for (const u of users) counted.add(u);
  }
  return counted.size;
}

function getDisplayName(room: Room, userId: string): string {
  return getMemberDisplayName(room, userId) ?? userId;
}

const linkButtonStyle: React.CSSProperties = {
  flexShrink: 0,
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: color.Primary.Main,
  font: 'inherit',
  cursor: 'pointer',
};

const secondaryButtonStyle: React.CSSProperties = {
  padding: `${config.space.S200} ${config.space.S400}`,
  borderRadius: config.radii.R300,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  backgroundColor: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  fontFamily: 'inherit',
  fontSize: '0.875rem',
};

type PollContentProps = {
  mEvent: MatrixEvent;
  mx: MatrixClient;
  roomId: string;
  /**
   * Render the poll as a read-only "final results" card (used by the timeline
   * poll-end event). Voting is disabled and results are always shown.
   */
  closedCard?: boolean;
};

export function PollContent({ mEvent, mx, roomId, closedCard = false }: PollContentProps) {
  const [votes, setVotes] = useState<VoteTally>(new Map());
  const [totalVotes, setTotalVotes] = useState(0);
  const [isEnded, setIsEnded] = useState(false);
  const [myVotes, setMyVotes] = useState<Set<string>>(new Set());
  const [voting, setVoting] = useState(false);
  const [undecryptableCount, setUndecryptableCount] = useState(0);
  const [voterAnswerId, setVoterAnswerId] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [ending, setEnding] = useState(false);

  const room = mx.getRoom(roomId);
  const content = mEvent.getContent();
  const pollData =
    (content[M_POLL_START.name] as PollStartSubtype) ||
    (content[M_POLL_START.altName] as PollStartSubtype);

  const eventId = mEvent.getId()!;
  const myUserId = mx.getUserId();

  const isUndisclosed = !!(pollData?.kind && M_POLL_KIND_UNDISCLOSED.matches(pollData.kind));

  const question = pollData ? getTextFromContent(pollData.question as Record<string, unknown>) : '';
  const answers = useMemo(() => pollData?.answers ?? [], [pollData]);
  const maxSelections = pollData?.max_selections ?? 1;
  const isMultiSelect = maxSelections > 1;
  const validAnswerIds = useMemo(() => new Set(answers.map((a) => a.id)), [answers]);

  // The room's native Poll model. Prefer the room-tracked instance (kept live by
  // useRoomPolls) so new relations route to it; construct + register one if the
  // room hasn't processed this poll yet.
  const poll = useMemo<Poll | undefined>(() => {
    if (!room || !pollData) return undefined;
    const existing = room.polls.get(eventId);
    if (existing) return existing;
    try {
      const created = new Poll(mEvent, mx, room);
      room.polls.set(eventId, created);
      return created;
    } catch {
      return undefined;
    }
  }, [room, pollData, eventId, mEvent, mx]);

  const recompute = useCallback(
    (responses: MatrixEvent[]) => {
      const endEventId = poll?.endEventId;
      const endEvent = endEventId ? room?.findEventById(endEventId) : undefined;
      const closedTs = endEvent?.getTs();
      const tally = tallyVotes(responses, validAnswerIds, maxSelections, closedTs);
      setVotes(tally);
      setTotalVotes(countVoters(tally));
      setIsEnded(!!poll?.isEnded);
      if (poll) setUndecryptableCount(poll.undecryptableRelationsCount);

      if (myUserId) {
        const myResponses = responses
          .filter((evt) => evt.getSender() === myUserId)
          .sort((a, b) => b.getTs() - a.getTs());
        if (myResponses.length > 0) {
          const myResponseData =
            (myResponses[0].getContent()[M_POLL_RESPONSE.name] as { answers?: string[] }) ||
            (myResponses[0].getContent()[M_POLL_RESPONSE.altName] as { answers?: string[] });
          const myAnswers = myResponseData?.answers?.filter((id) => validAnswerIds.has(id)) ?? [];
          setMyVotes(new Set(myAnswers.slice(0, maxSelections)));
        } else {
          setMyVotes(new Set());
        }
      }
    },
    [poll, room, validAnswerIds, maxSelections, myUserId]
  );

  useEffect(() => {
    if (!poll) return undefined;
    let cancelled = false;

    const refresh = async () => {
      try {
        const relations = await poll.getResponses();
        if (cancelled) return;
        recompute(relations.getRelations());
      } catch {
        // Keep last known tally if responses can't be fetched.
      }
    };

    refresh();

    const onResponses = () => refresh();
    const onEnd = () => refresh();
    const onUpdate = () => refresh();
    const onUndecryptable = () => setUndecryptableCount(poll.undecryptableRelationsCount);

    poll.on(PollEvent.Responses, onResponses);
    poll.on(PollEvent.End, onEnd);
    poll.on(PollEvent.Update, onUpdate);
    poll.on(PollEvent.UndecryptableRelations, onUndecryptable);

    return () => {
      cancelled = true;
      poll.off(PollEvent.Responses, onResponses);
      poll.off(PollEvent.End, onEnd);
      poll.off(PollEvent.Update, onUpdate);
      poll.off(PollEvent.UndecryptableRelations, onUndecryptable);
    };
  }, [poll, recompute]);

  // Close the voter list when the poll model changes underneath us.
  useEffect(() => {
    setVoterAnswerId(null);
  }, [eventId]);

  const readOnly = closedCard;
  const ended = isEnded || closedCard;

  const handleVote = async (answerId: string) => {
    if (readOnly || ended || voting) return;

    let newSelections: string[];
    if (isMultiSelect) {
      const current = new Set(myVotes);
      if (current.has(answerId)) {
        current.delete(answerId);
      } else {
        if (current.size >= maxSelections) return;
        current.add(answerId);
      }
      newSelections = [...current];
    } else {
      if (myVotes.has(answerId)) return;
      newSelections = [answerId];
    }

    // Optimiztic update: immediately reflect the vote in UI. The authoritative
    // tally reconciles when the response echo flows back through the Poll model.
    const oldMyVotes = myVotes;
    const newMyVotesSet = new Set(newSelections);
    setMyVotes(newMyVotesSet);

    const newVotes = new Map(votes);
    if (myUserId) {
      for (const oldId of oldMyVotes) {
        const voters = newVotes.get(oldId);
        if (voters) {
          const updated = new Set(voters);
          updated.delete(myUserId);
          if (updated.size === 0) newVotes.delete(oldId);
          else newVotes.set(oldId, updated);
        }
      }
      for (const newId of newMyVotesSet) {
        if (!newVotes.has(newId)) newVotes.set(newId, new Set());
        newVotes.get(newId)!.add(myUserId);
      }
    }
    setVotes(newVotes);
    setTotalVotes(countVoters(newVotes));

    setVoting(true);
    try {
      await mx.sendEvent(roomId, M_POLL_RESPONSE.name as any, {
        'm.relates_to': {
          rel_type: 'm.reference',
          event_id: eventId,
        },
        [M_POLL_RESPONSE.name]: {
          answers: newSelections,
        },
      });
    } catch {
      // Revert on failure, then reconcile from the model.
      setMyVotes(oldMyVotes);
      if (poll) {
        try {
          const relations = await poll.getResponses();
          recompute(relations.getRelations());
        } catch {
          setVotes(votes);
          setTotalVotes(countVoters(votes));
        }
      }
    } finally {
      setVoting(false);
    }
  };

  const handleOptionKeyDown = (e: React.KeyboardEvent, answerId: string) => {
    if (readOnly || ended) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleVote(answerId);
    }
  };

  if (!pollData) {
    return (
      <Text size="T300" priority="300">
        <i>Failed to load poll</i>
      </Text>
    );
  }

  const showResults = ended || !isUndisclosed;
  const wrappingTextStyle: React.CSSProperties = {
    minWidth: 64,
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
  };
  const maxAnswerVotes = Math.max(0, ...answers.map((a) => votes.get(a.id)?.size ?? 0));
  const voterList = voterAnswerId ? [...(votes.get(voterAnswerId) ?? [])] : [];

  const interactiveGroup = !readOnly && !ended;
  let groupRole: 'group' | 'radiogroup' | undefined;
  if (interactiveGroup) groupRole = isMultiSelect ? 'group' : 'radiogroup';

  // A poll's creator may edit it until the first vote arrives (MSC3381).
  const canEdit =
    !readOnly &&
    !ended &&
    !mEvent.isRedacted() &&
    totalVotes === 0 &&
    !!myUserId &&
    mEvent.getSender() === myUserId;

  // The creator or a redaction-capable user may end the poll.
  const canEnd =
    !readOnly &&
    !ended &&
    !mEvent.isRedacted() &&
    !!myUserId &&
    !!room &&
    (mEvent.getSender() === myUserId ||
      !!room
        .getLiveTimeline()
        .getState(EventTimeline.FORWARDS)
        ?.maySendRedactionForEvent(mEvent, myUserId));

  const handleEndPoll = async () => {
    if (!canEnd || ending) return;
    setEnding(true);
    try {
      await mx.sendEvent(roomId, M_POLL_END.name as any, {
        'm.relates_to': {
          rel_type: 'm.reference',
          event_id: eventId,
        },
        [M_POLL_END.name]: {},
        [M_TEXT.name]: `${question} (poll ended)`,
        body: `${question} (poll ended)`,
      });
      setEndConfirmOpen(false);
    } catch {
      // leave the confirm open so the user can retry
    } finally {
      setEnding(false);
    }
  };

  return (
    <Box
      direction="Column"
      gap="200"
      style={{
        width: '100%',
        maxWidth: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        padding: config.space.S200,
      }}
    >
      <Box direction="Row" gap="200" alignItems="Center" style={{ minWidth: 0 }}>
        <Text size="H6" priority="500" style={wrappingTextStyle}>
          <b>{question}</b>
        </Text>
      </Box>

      {ended && (
        <Text size="T200" priority="300">
          <i>{closedCard ? 'Final results' : 'Poll ended'}</i> &middot; {totalVotes}{' '}
          {totalVotes === 1 ? 'vote' : 'votes'}
        </Text>
      )}
      {!ended && isMultiSelect && (
        <Text size="T200" priority="300">
          Select up to {maxSelections}
        </Text>
      )}

      <Box
        direction="Column"
        gap="100"
        role={groupRole}
        aria-label={interactiveGroup ? question : undefined}
      >
        {answers.map((answer) => {
          const answerText = getTextFromContent(answer as unknown as Record<string, unknown>);
          const answerVotes = votes.get(answer.id)?.size ?? 0;
          const percentage = totalVotes > 0 ? Math.round((answerVotes / totalVotes) * 100) : 0;
          const isMyVote = myVotes.has(answer.id);
          const isWinner = ended && answerVotes > 0 && answerVotes === maxAnswerVotes;
          const interactive = !readOnly && !ended;
          const canShowVoters = showResults && !isUndisclosed && answerVotes > 0 && !!room;
          let optionRole: 'checkbox' | 'radio' | undefined;
          if (interactive) optionRole = isMultiSelect ? 'checkbox' : 'radio';
          let barColor = color.SurfaceVariant.ContainerActive;
          if (isWinner) barColor = color.Success.Container;
          else if (isMyVote) barColor = color.Primary.Container;

          return (
            <Box
              key={answer.id}
              direction="Column"
              style={{
                position: 'relative',
                padding: `${config.space.S100} ${config.space.S200}`,
                borderRadius: config.radii.R300,
                border: `1px solid ${
                  isMyVote ? color.Primary.Main : color.SurfaceVariant.ContainerLine
                }`,
                overflow: 'hidden',
                backgroundColor: color.SurfaceVariant.Container,
              }}
            >
              {showResults && (
                <div
                  aria-hidden
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    height: '100%',
                    width: `${percentage}%`,
                    backgroundColor: barColor,
                    transition: 'width 0.3s ease',
                    zIndex: 0,
                  }}
                />
              )}
              <Box
                direction="Row"
                justifyContent="SpaceBetween"
                alignItems="Center"
                style={{ position: 'relative', zIndex: 1, minWidth: 0, gap: config.space.S200 }}
              >
                <button
                  type="button"
                  onClick={interactive ? () => handleVote(answer.id) : undefined}
                  onKeyDown={(e) => handleOptionKeyDown(e, answer.id)}
                  disabled={!interactive}
                  role={optionRole}
                  aria-checked={interactive ? isMyVote : undefined}
                  style={{
                    display: 'flex',
                    flexGrow: 1,
                    minWidth: 0,
                    alignItems: 'center',
                    gap: config.space.S200,
                    padding: 0,
                    margin: 0,
                    border: 'none',
                    background: 'transparent',
                    color: 'inherit',
                    font: 'inherit',
                    textAlign: 'left',
                    cursor: interactive ? 'pointer' : 'default',
                  }}
                >
                  {isMyVote && (
                    <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                      &#10003;
                    </Text>
                  )}
                  <Text as="span" size="T300" priority="400" style={wrappingTextStyle}>
                    {answerText}
                  </Text>
                </button>
                {showResults &&
                  (canShowVoters ? (
                    <button
                      type="button"
                      onClick={() => setVoterAnswerId(answer.id)}
                      title="Show voters"
                      style={{
                        flexShrink: 0,
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        color: color.Primary.Main,
                        font: 'inherit',
                        cursor: 'pointer',
                      }}
                    >
                      <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                        {answerVotes} ({percentage}%)
                      </Text>
                    </button>
                  ) : (
                    <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
                      {answerVotes} ({percentage}%)
                    </Text>
                  ))}
              </Box>
            </Box>
          );
        })}
      </Box>

      {undecryptableCount > 0 && (
        <Text size="T200" priority="300">
          <i>
            {undecryptableCount} {undecryptableCount === 1 ? 'vote' : 'votes'} couldn&apos;t be
            decrypted
          </i>
        </Text>
      )}

      {!ended && (
        <Box direction="Row" justifyContent="SpaceBetween" alignItems="Center" gap="200">
          <Text size="T200" priority="300">
            {isUndisclosed
              ? 'Results are hidden until the poll ends'
              : `${totalVotes} ${totalVotes === 1 ? 'vote' : 'votes'}`}
          </Text>
          <Box direction="Row" alignItems="Center" gap="300" style={{ flexShrink: 0 }}>
            {canEdit && (
              <button type="button" onClick={() => setEditOpen(true)} style={linkButtonStyle}>
                <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                  Edit
                </Text>
              </button>
            )}
            {canEnd && (
              <button type="button" onClick={() => setEndConfirmOpen(true)} style={linkButtonStyle}>
                <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                  End poll
                </Text>
              </button>
            )}
          </Box>
        </Box>
      )}

      {editOpen && (
        <PollCreateDialog
          roomId={roomId}
          mx={mx}
          editEvent={mEvent}
          onClose={() => setEditOpen(false)}
        />
      )}

      {endConfirmOpen && (
        <DrawerOrModal
          open
          requestClose={() => !ending && setEndConfirmOpen(false)}
          scope="poll-end-confirm"
          modalFlexHeight
        >
          <Box direction="Column" gap="400" style={{ padding: config.space.S400, minWidth: 0 }}>
            <Box direction="Column" gap="100">
              <Text size="H5">
                <b>End poll?</b>
              </Text>
              <Text size="T300" priority="300">
                No more votes will be accepted and the final results will be shown to everyone.
              </Text>
            </Box>
            <Box direction="Row" justifyContent="End" gap="200">
              <button
                type="button"
                onClick={() => setEndConfirmOpen(false)}
                disabled={ending}
                style={secondaryButtonStyle}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleEndPoll}
                disabled={ending}
                style={{
                  ...secondaryButtonStyle,
                  border: 'none',
                  backgroundColor: color.Primary.Main,
                  color: color.Primary.OnMain,
                  fontWeight: 600,
                }}
              >
                {ending ? 'Ending…' : 'End poll'}
              </button>
            </Box>
          </Box>
        </DrawerOrModal>
      )}

      {voterAnswerId && room && (
        <DrawerOrModal
          open
          requestClose={() => setVoterAnswerId(null)}
          scope="poll-voters"
          modalFlexHeight
        >
          <Box direction="Column" gap="100" style={{ padding: config.space.S400, minWidth: 0 }}>
            <Text size="H5">
              <b>Voters ({voterList.length})</b>
            </Text>
            <Box direction="Column" gap="100" style={{ maxHeight: '50vh', overflowY: 'auto' }}>
              {voterList.map((userId) => (
                <Text key={userId} size="T300" priority="400" style={wrappingTextStyle}>
                  {getDisplayName(room, userId)}
                </Text>
              ))}
            </Box>
          </Box>
        </DrawerOrModal>
      )}
    </Box>
  );
}
