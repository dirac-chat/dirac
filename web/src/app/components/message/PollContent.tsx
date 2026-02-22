import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { MatrixEvent, MatrixClient, RelationType, Room } from 'matrix-js-sdk';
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

function getTextFromContent(content: Record<string, unknown>): string {
  return (
    (content[M_TEXT.name] as string) ||
    (content[M_TEXT.altName] as string) ||
    (content['body'] as string) ||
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

function getDisplayName(room: Room, userId: string): string {
  return getMemberDisplayName(room, userId) ?? userId;
}

type PollContentProps = {
  mEvent: MatrixEvent;
  mx: MatrixClient;
  roomId: string;
};

export function PollContent({ mEvent, mx, roomId }: PollContentProps) {
  const [votes, setVotes] = useState<VoteTally>(new Map());
  const [totalVotes, setTotalVotes] = useState(0);
  const [isEnded, setIsEnded] = useState(false);
  const [endTs, setEndTs] = useState<number | undefined>();
  const [myVotes, setMyVotes] = useState<Set<string>>(new Set());
  const [voting, setVoting] = useState(false);
  const [voterPopup, setVoterPopup] = useState<{ answerId: string; x: number; y: number } | null>(null);

  const room = mx.getRoom(roomId);
  const content = mEvent.getContent();
  const pollData =
    (content[M_POLL_START.name] as PollStartSubtype) ||
    (content[M_POLL_START.altName] as PollStartSubtype);

  const eventId = mEvent.getId()!;
  const myUserId = mx.getUserId();

  const isUndisclosed =
    pollData?.kind &&
    M_POLL_KIND_UNDISCLOSED.matches(pollData.kind);

  const question = pollData ? getTextFromContent(pollData.question as Record<string, unknown>) : '';
  const answers = pollData?.answers ?? [];
  const maxSelections = pollData?.max_selections ?? 1;
  const isMultiSelect = maxSelections > 1;
  const validAnswerIds = useMemo(() => new Set(answers.map((a) => a.id)), [answers]);

  const fetchResponses = useCallback(async () => {
    try {
      let allEvents: MatrixEvent[] = [];
      let nextBatch: string | null | undefined;

      do {
        const result = await mx.relations(
          roomId,
          eventId,
          RelationType.Reference,
          undefined,
          { from: nextBatch || undefined, limit: 50 }
        );
        allEvents = allEvents.concat(result.events);
        nextBatch = result.nextBatch;
      } while (nextBatch);

      const endEvent = allEvents.find((evt) => M_POLL_END.matches(evt.getType()));
      if (endEvent) {
        setIsEnded(true);
        setEndTs(endEvent.getTs());
      }

      const responseEvents = allEvents.filter((evt) => M_POLL_RESPONSE.matches(evt.getType()));
      const tally = tallyVotes(responseEvents, validAnswerIds, maxSelections, endEvent?.getTs());
      setVotes(tally);

      let total = 0;
      const counted = new Set<string>();
      for (const [, users] of tally) {
        for (const u of users) {
          if (!counted.has(u)) {
            counted.add(u);
            total++;
          }
        }
      }
      setTotalVotes(total);

      if (myUserId) {
        const myResponses = responseEvents
          .filter((evt) => evt.getSender() === myUserId)
          .sort((a, b) => b.getTs() - a.getTs());
        if (myResponses.length > 0) {
          const myResponseData =
            (myResponses[0].getContent()[M_POLL_RESPONSE.name] as { answers?: string[] }) ||
            (myResponses[0].getContent()[M_POLL_RESPONSE.altName] as { answers?: string[] });
          const myAnswers = myResponseData?.answers?.filter((id) => validAnswerIds.has(id)) ?? [];
          setMyVotes(new Set(myAnswers.slice(0, maxSelections)));
        }
      }
    } catch {
      // Failed to fetch relations
    }
  }, [mx, roomId, eventId, validAnswerIds, myUserId, maxSelections]);

  useEffect(() => {
    fetchResponses();
  }, [fetchResponses]);

  // Close voter popup on click outside
  useEffect(() => {
    if (!voterPopup) return undefined;
    const close = () => setVoterPopup(null);
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
    };
  }, [voterPopup]);

  const handleVote = async (answerId: string) => {
    if (isEnded || voting) return;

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

    // Optimiztic update: immediately reflect the vote in UI
    const oldMyVotes = myVotes;
    const newMyVotesSet = new Set(newSelections);
    setMyVotes(newMyVotesSet);

    // Update vote tally optimiztically
    const newVotes = new Map(votes);
    if (myUserId) {
      // Remove old votes
      for (const oldId of oldMyVotes) {
        const voters = newVotes.get(oldId);
        if (voters) {
          const updated = new Set(voters);
          updated.delete(myUserId);
          if (updated.size === 0) newVotes.delete(oldId);
          else newVotes.set(oldId, updated);
        }
      }
      // Add new votes
      for (const newId of newMyVotesSet) {
        if (!newVotes.has(newId)) newVotes.set(newId, new Set());
        newVotes.get(newId)!.add(myUserId);
      }
    }
    setVotes(newVotes);

    // Recount
    const counted = new Set<string>();
    for (const [, users] of newVotes) {
      for (const u of users) counted.add(u);
    }
    setTotalVotes(counted.size);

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
      // Revert on failure
      setMyVotes(oldMyVotes);
      fetchResponses();
    } finally {
      setVoting(false);
    }
  };

  const handleContextMenu = (e: React.MouseEvent, answerId: string) => {
    const voters = votes.get(answerId);
    if (!voters || voters.size === 0) return;
    e.preventDefault();
    e.stopPropagation();
    setVoterPopup({ answerId, x: e.clientX, y: e.clientY });
  };

  if (!pollData) {
    return (
      <Text size="T300" priority="300">
        <i>Failed to load poll</i>
      </Text>
    );
  }

  const showResults = isEnded || !isUndisclosed;
  const wrappingTextStyle: React.CSSProperties = {
    minWidth: 64,
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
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

      {isEnded && (
        <Text size="T200" priority="300">
          <i>Poll ended</i> &middot; {totalVotes} {totalVotes === 1 ? 'vote' : 'votes'}
        </Text>
      )}
      {!isEnded && isMultiSelect && (
        <Text size="T200" priority="300">
          Select up to {maxSelections}
        </Text>
      )}

      <Box direction="Column" gap="100">
        {answers.map((answer) => {
          const answerText = getTextFromContent(answer as unknown as Record<string, unknown>);
          const answerVotes = votes.get(answer.id)?.size ?? 0;
          const percentage = totalVotes > 0 ? Math.round((answerVotes / totalVotes) * 100) : 0;
          const isMyVote = myVotes.has(answer.id);
          const isWinner =
            isEnded &&
            answerVotes > 0 &&
            answerVotes === Math.max(...answers.map((a) => votes.get(a.id)?.size ?? 0));

          return (
            <Box
              key={answer.id}
              direction="Column"
              onClick={() => !isEnded && handleVote(answer.id)}
              onContextMenu={(e: React.MouseEvent) => handleContextMenu(e, answer.id)}
              style={{
                position: 'relative',
                padding: `${config.space.S100} ${config.space.S200}`,
                borderRadius: config.radii.R300,
                border: `1px solid ${isMyVote ? color.Primary.Main : color.SurfaceVariant.ContainerLine}`,
                cursor: isEnded ? 'default' : 'pointer',
                overflow: 'hidden',
                backgroundColor: color.SurfaceVariant.Container,
              }}
            >
              {showResults && (
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    height: '100%',
                    width: `${percentage}%`,
                    backgroundColor: isWinner
                      ? color.Success.Container
                      : isMyVote
                        ? color.Primary.Container
                        : color.SurfaceVariant.ContainerActive,
                    transition: 'width 0.3s ease',
                    zIndex: 0,
                  }}
                />
              )}
              <Box
                direction="Row"
                justifyContent="SpaceBetween"
                alignItems="Center"
                style={{ position: 'relative', zIndex: 1, minWidth: 0 }}
              >
                <Box direction="Row" gap="200" alignItems="Center" style={{ minWidth: 0, flexGrow: 1 }}>
                  {isMyVote && (
                    <Text size="T200" style={{ color: color.Primary.Main }}>
                      &#10003;
                    </Text>
                  )}
                  <Text size="T300" priority="400" style={wrappingTextStyle}>
                    {answerText}
                  </Text>
                </Box>
                {showResults && (
                  <Text size="T200" priority="300">
                    {answerVotes} ({percentage}%)
                  </Text>
                )}
              </Box>
            </Box>
          );
        })}
      </Box>

      {!isEnded && (
        <Text size="T200" priority="300">
          {totalVotes} {totalVotes === 1 ? 'vote' : 'votes'}
        </Text>
      )}

      {/* Voter list popup on right-click */}
      {voterPopup && room && (
        <div
          style={{
            position: 'fixed',
            left: voterPopup.x,
            top: voterPopup.y,
            zIndex: 9999,
            backgroundColor: color.SurfaceVariant.Container,
            border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
            borderRadius: config.radii.R300,
            padding: config.space.S200,
            maxHeight: '200px',
            overflowY: 'auto',
            minWidth: '120px',
            boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <Text size="T200" priority="300" style={{ marginBottom: '4px' }}>
            <b>Voters ({votes.get(voterPopup.answerId)?.size ?? 0})</b>
          </Text>
          {[...(votes.get(voterPopup.answerId) ?? [])].map((userId) => (
            <Text key={userId} size="T200" priority="400" style={{ padding: '2px 0' }}>
              {getDisplayName(room, userId)}
            </Text>
          ))}
        </div>
      )}
    </Box>
  );
}
