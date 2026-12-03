import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, color, config, toRem } from 'folds';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { PollCreateDialog } from '../../../components/poll-create/PollCreateDialog';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { Focus, JsonValue, PollState } from '../../../../backend/protocol.gen';
import {
  mayHaveVotes,
  nextSelection,
  pollEditRefusal,
  pollEnd,
  pollReferencesRequest,
  pollResponse,
  pollTally,
} from './poll';

const wrappingTextStyle: React.CSSProperties = {
  minWidth: 0,
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
};

const linkButtonStyle: React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  font: 'inherit',
  cursor: 'pointer',
};

const dialogButtonStyle: React.CSSProperties = {
  padding: `${config.space.S100} ${config.space.S300}`,
  borderRadius: config.radii.R300,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
};

type PollViewProps = {
  roomId: string;
  /** The timeline the poll is shown in: votes are sent through it. */
  focus: Focus;
  /** The event the poll started with; absent until it has been sent. */
  eventId?: string;
  poll: PollState;
  /** What the poll's event holds now: the content of its latest edit. */
  content?: Record<string, unknown>;
  /** The account made the poll. */
  isOwn?: boolean;
  /** Whether the account may close the poll. */
  canEnd: boolean;
  nameOf: (userId: string) => string;
  /**
   * Shows the poll as its final results, where it was ended: nothing to
   * vote for, the result always shown.
   */
  closedCard?: boolean;
};

/**
 * A poll: its question, the answers to vote for, and the result as far as
 * the poll shows it. The backend counts the votes; this sends them.
 */
export function PollView({
  roomId,
  focus,
  eventId,
  poll,
  content,
  isOwn = false,
  canEnd,
  nameOf,
  closedCard = false,
}: PollViewProps) {
  const command = useCommand();
  const myUserId = useAccount();
  const [busy, setBusy] = useState(false);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [votersOf, setVotersOf] = useState<string>();

  const tally = useMemo(() => pollTally(poll, myUserId), [poll, myUserId]);
  const ended = closedCard || poll.endTs !== undefined;
  const undisclosed = poll.kind === 'undisclosed';
  // An open poll that keeps its result to itself shows nothing until it ends.
  const showResults = ended || !undisclosed;
  const multiSelect = poll.maxSelections > 1;
  const interactive = !ended && !!eventId && !busy;
  // Once the poll has ended, its answers are a result rather than a choice.
  let groupRole: 'group' | 'radiogroup' | undefined;
  let optionRole: 'checkbox' | 'radio' | undefined;
  if (!ended) {
    groupRole = multiSelect ? 'group' : 'radiogroup';
    optionRole = multiSelect ? 'checkbox' : 'radio';
  }

  const send = async (event: { eventType: string; content: Record<string, unknown> }) => {
    setBusy(true);
    try {
      await command('timeline.send', {
        roomId,
        focus,
        eventType: event.eventType,
        content: event.content as JsonValue,
      });
    } catch (error) {
      console.error('[PollView] Failed to send:', error);
    } finally {
      setBusy(false);
    }
  };

  const handleVote = (answerId: string) => {
    if (!interactive || !eventId) return;
    const answers = nextSelection(tally.mine, answerId, poll.maxSelections);
    if (answers) send(pollResponse(eventId, answers));
  };

  const handleEnd = async () => {
    if (!eventId) return;
    await send(pollEnd(eventId, poll.question));
    setEndConfirmOpen(false);
  };

  // Whoever made a poll may change it until the first vote arrives (MSC3381).
  // The timeline holds only the votes it has loaded (a poll opened from a
  // link shows those around it), so the homeserver confirms there is none.
  const mayEdit = !ended && isOwn && tally.voters === 0 && !!eventId && !!content;
  const [noVotesOnServer, setNoVotesOnServer] = useState(false);
  const askForVotes = useCallback(async (): Promise<boolean> => {
    if (!eventId) return true;
    try {
      return await mayHaveVotes((from) =>
        command('raw.request', pollReferencesRequest(roomId, eventId, from))
      );
    } catch {
      return true;
    }
  }, [command, roomId, eventId]);
  useEffect(() => {
    setNoVotesOnServer(false);
    if (!mayEdit) return undefined;
    let current = true;
    askForVotes().then((votes) => {
      if (current) setNoVotesOnServer(!votes);
    });
    return () => {
      current = false;
    };
  }, [mayEdit, askForVotes]);
  const canEdit = mayEdit && noVotesOnServer;
  const handleEditClick = async () => {
    // A vote may have arrived since: ask again.
    const votes = await askForVotes();
    setNoVotesOnServer(!votes);
    if (!votes) setEditOpen(true);
  };
  // And again when the change is saved: answers are matched to votes by
  // their ids, so a change must not cross a vote.
  const endedRef = useRef(ended);
  endedRef.current = ended;
  const votersRef = useRef(tally.voters);
  votersRef.current = tally.voters;
  const checkEdit = useCallback(async () => {
    const votes = (await askForVotes()) || votersRef.current > 0;
    if (votes) setNoVotesOnServer(false);
    return pollEditRefusal({ ended: endedRef.current, mayHaveVotes: votes });
  }, [askForVotes]);

  const voters = votersOf
    ? poll.votes.find((votes) => votes.answerId === votersOf)?.voters ?? []
    : [];

  return (
    <Box
      direction="Column"
      gap="200"
      data-testid={closedCard ? 'poll-results' : 'poll'}
      style={{
        // A message is as wide as what it holds; a poll takes room for its
        // answers and their bars, as far as the room is wide.
        width: toRem(420),
        maxWidth: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        padding: config.space.S200,
      }}
    >
      <Text size="H6" priority="500" style={wrappingTextStyle}>
        <b>{poll.question}</b>
      </Text>

      {ended && (
        <Text size="T200" priority="300">
          <i>{closedCard ? 'Final results' : 'Poll ended'}</i> &middot; {tally.voters}{' '}
          {tally.voters === 1 ? 'vote' : 'votes'}
        </Text>
      )}
      {!ended && multiSelect && (
        <Text size="T200" priority="300">
          Select up to {poll.maxSelections}
        </Text>
      )}

      <Box direction="Column" gap="100" role={groupRole}>
        {poll.answers.map((answer) => {
          const count = tally.counts.get(answer.id) ?? 0;
          const percentage = tally.voters > 0 ? Math.round((count / tally.voters) * 100) : 0;
          const mine = tally.mine.has(answer.id);
          const winner = ended && count > 0 && count === tally.most;
          let barColor = color.SurfaceVariant.ContainerActive;
          if (winner) barColor = color.Success.Container;
          else if (mine) barColor = color.Primary.Container;

          return (
            <Box
              key={answer.id}
              direction="Column"
              style={{
                position: 'relative',
                padding: `${config.space.S100} ${config.space.S200}`,
                borderRadius: config.radii.R300,
                border: `1px solid ${
                  mine ? color.Primary.Main : color.SurfaceVariant.ContainerLine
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
                justifyContent="SpaceBetween"
                alignItems="Center"
                style={{ position: 'relative', zIndex: 1, minWidth: 0, gap: config.space.S200 }}
              >
                <button
                  type="button"
                  onClick={() => handleVote(answer.id)}
                  disabled={!interactive}
                  role={optionRole}
                  aria-checked={ended ? undefined : mine}
                  style={{
                    ...linkButtonStyle,
                    display: 'flex',
                    flexGrow: 1,
                    minWidth: 0,
                    alignItems: 'center',
                    gap: config.space.S200,
                    margin: 0,
                    color: 'inherit',
                    textAlign: 'left',
                    cursor: interactive ? 'pointer' : 'default',
                  }}
                >
                  {mine && (
                    <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                      &#10003;
                    </Text>
                  )}
                  <Text as="span" size="T300" priority="400" style={wrappingTextStyle}>
                    {answer.text}
                  </Text>
                </button>
                {showResults &&
                  (count > 0 && !undisclosed ? (
                    <button
                      type="button"
                      onClick={() => setVotersOf(answer.id)}
                      title="Show voters"
                      style={{ ...linkButtonStyle, flexShrink: 0 }}
                    >
                      <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                        {count} ({percentage}%)
                      </Text>
                    </button>
                  ) : (
                    <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
                      {count} ({percentage}%)
                    </Text>
                  ))}
              </Box>
            </Box>
          );
        })}
      </Box>

      {!ended && (
        <Box justifyContent="SpaceBetween" alignItems="Center" gap="200">
          <Text size="T200" priority="300">
            {undisclosed
              ? 'Results are hidden until the poll ends'
              : `${tally.voters} ${tally.voters === 1 ? 'vote' : 'votes'}`}
          </Text>
          <Box alignItems="Center" gap="300" shrink="No">
            {canEdit && (
              <button type="button" onClick={handleEditClick} style={linkButtonStyle}>
                <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                  Edit
                </Text>
              </button>
            )}
            {canEnd && eventId && (
              <button type="button" onClick={() => setEndConfirmOpen(true)} style={linkButtonStyle}>
                <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                  End poll
                </Text>
              </button>
            )}
          </Box>
        </Box>
      )}

      {editOpen && eventId && content && (
        <PollCreateDialog
          roomId={roomId}
          focus={focus}
          edit={{ eventId, content, check: checkEdit }}
          onClose={() => setEditOpen(false)}
        />
      )}

      {endConfirmOpen && (
        <DrawerOrModal
          open
          requestClose={() => !busy && setEndConfirmOpen(false)}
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
            <Box justifyContent="End" gap="200">
              <button
                type="button"
                onClick={() => setEndConfirmOpen(false)}
                disabled={busy}
                style={dialogButtonStyle}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleEnd}
                disabled={busy}
                style={{
                  ...dialogButtonStyle,
                  border: 'none',
                  backgroundColor: color.Primary.Main,
                  color: color.Primary.OnMain,
                  fontWeight: 600,
                }}
              >
                {busy ? 'Ending…' : 'End poll'}
              </button>
            </Box>
          </Box>
        </DrawerOrModal>
      )}

      {votersOf && (
        <DrawerOrModal
          open
          requestClose={() => setVotersOf(undefined)}
          scope="poll-voters"
          modalFlexHeight
        >
          <Box direction="Column" gap="100" style={{ padding: config.space.S400, minWidth: 0 }}>
            <Text size="H5">
              <b>Voters ({voters.length})</b>
            </Text>
            <Box direction="Column" gap="100" style={{ maxHeight: '50vh', overflowY: 'auto' }}>
              {voters.map((userId) => (
                <Text key={userId} size="T300" priority="400" style={wrappingTextStyle}>
                  {nameOf(userId)}
                </Text>
              ))}
            </Box>
          </Box>
        </DrawerOrModal>
      )}
    </Box>
  );
}
