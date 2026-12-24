import React, { useId, useMemo, useState } from 'react';
import { useAtom } from 'jotai';
import { Box, Text, color, config, toRem } from 'folds';
import { Announced } from '../../../components/Announced';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { PollCreateDialog } from '../../../components/poll-create/PollCreateDialog';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { Focus, JsonValue, PollState } from '../../../../backend/protocol.gen';
import { usePushNotice } from '../../../hooks/useNotice';
import { ACT, MeantPresses, useMeantPress } from '../../../hooks/useMeantPress';
import { uncountedVoteKey, uncountedVotesAtom } from '../../../state/uncountedVotes';
import { failureText } from '../../../utils/failureText';
import { wasCancelled } from '../../../utils/quietRetry';
import { nextSelection, pollEnd, pollResponse, pollTally, sameAnswers } from './poll';
import * as css from './styles.css';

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
  showHidden: boolean;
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
  showHidden,
  eventId,
  poll,
  content,
  isOwn = false,
  canEnd,
  nameOf,
  closedCard = false,
}: PollViewProps) {
  const command = useCommand();
  const pushNotice = usePushNotice();
  const uncountedId = useId();
  const onlyMeant = useMeantPress('');
  const [busy, setBusy] = useState(false);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [endFailure, setEndFailure] = useState<string>();
  const [editOpen, setEditOpen] = useState(false);
  const [votersOf, setVotersOf] = useState<string>();

  const tally = useMemo(() => pollTally(poll), [poll]);
  const ended = closedCard || poll.endTs !== undefined;
  // What the account chose last, where that vote could not be sent.
  const voteKey = uncountedVoteKey(useAccount(), eventId ?? '');
  const [uncountedVotes, setUncountedVotes] = useAtom(uncountedVotesAtom);
  const refused = ended ? undefined : uncountedVotes.get(voteKey);
  const uncounted = refused && !sameAnswers(refused, tally.mine) ? refused : undefined;
  const chosen = useMemo(() => (uncounted ? new Set(uncounted) : tally.mine), [uncounted, tally]);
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

  /** Sends an event of the poll; `failed` hears of one that could not be sent. */
  const send = async (
    event: { eventType: string; content: Record<string, unknown> },
    failed: (error: unknown) => void
  ): Promise<boolean> => {
    setBusy(true);
    try {
      await command('timeline.send', {
        roomId,
        focus,
        showHidden,
        eventType: event.eventType,
        content: event.content as JsonValue,
      });
      return true;
    } catch (error) {
      console.error('[PollView] Failed to send:', error);
      if (!wasCancelled(error)) failed(error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const keepUncounted = (answers: readonly string[] | undefined) =>
    setUncountedVotes((votes) => {
      const next = new Map(votes);
      if (answers) next.set(voteKey, answers);
      else next.delete(voteKey);
      return next;
    });

  const vote = async (answers: string[]) => {
    if (!interactive || !eventId) return;
    const sent = await send(pollResponse(eventId, answers), (error) => {
      keepUncounted(answers);
      pushNotice(failureText('Your vote was not sent', error), 'error');
    });
    if (sent) keepUncounted(undefined);
  };

  const handleVote = (answerId: string) => {
    if (!interactive) return;
    // Pressed again, the one choice that was not sent is tried again.
    const answers =
      uncounted && poll.maxSelections <= 1 && chosen.has(answerId)
        ? [answerId]
        : nextSelection(chosen, answerId, poll.maxSelections);
    if (!answers) return;
    if (sameAnswers(answers, tally.mine)) keepUncounted(undefined);
    else vote(answers);
  };

  const handleEnd = async () => {
    if (!eventId || busy) return;
    setEndFailure(undefined);
    const sent = await send(pollEnd(eventId, poll.question), (error) =>
      setEndFailure(failureText('The poll was not ended', error))
    );
    if (sent) setEndConfirmOpen(false);
  };

  // Whoever made a poll may change it until the first vote arrives
  // (MSC3381). The backend knows every vote the homeserver has, and checks
  // again when the change is sent.
  const canEdit = !ended && isOwn && poll.editable && !!eventId && !!content;

  const voters = votersOf
    ? poll.votes.find((votes) => votes.answerId === votersOf)?.voters ?? []
    : [];

  return (
    <Box
      direction="Column"
      gap="200"
      // Pressed twice, an answer is chosen, not taken back.
      onClickCapture={onlyMeant}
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
          const mine = chosen.has(answer.id);
          const counted = tally.mine.has(answer.id);
          const winner = ended && count > 0 && count === tally.most;
          let barColor = color.SurfaceVariant.ContainerActive;
          if (winner) barColor = color.Success.Container;
          else if (counted) barColor = color.Primary.Container;

          return (
            <Box
              key={answer.id}
              direction="Column"
              style={{
                position: 'relative',
                padding: `${config.space.S100} ${config.space.S200}`,
                borderRadius: config.radii.R300,
                border: `1px ${mine && !counted ? 'dashed' : 'solid'} ${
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
                  {...ACT}
                  onClick={() => handleVote(answer.id)}
                  disabled={ended || !eventId}
                  // Not disabled while it is sent: that would take the focus away.
                  aria-disabled={busy || undefined}
                  role={optionRole}
                  aria-checked={ended ? undefined : mine}
                  aria-describedby={mine && !counted ? uncountedId : undefined}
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

      {uncounted && (
        <Box
          alignItems="Center"
          gap="200"
          wrap="Wrap"
          style={{ color: color.Critical.Main }}
          data-testid="poll-uncounted"
        >
          <Text as="span" size="T200" id={uncountedId}>
            {tally.mine.size > 0
              ? 'Your changed vote is not counted yet'
              : 'Your vote is not counted yet'}
          </Text>
          <button
            type="button"
            className={css.MessageFailedToSendAction}
            onClick={() => vote([...uncounted])}
            aria-disabled={busy || undefined}
          >
            <Text as="span" size="T200">
              Retry
            </Text>
          </button>
        </Box>
      )}

      {poll.unreadable > 0 && (
        <Text size="T200" priority="300">
          <i>
            {poll.unreadable} {poll.unreadable === 1 ? 'vote' : 'votes'} couldn&apos;t be decrypted
          </i>
        </Text>
      )}
      {poll.incomplete && showResults && (
        <Text size="T200" priority="300" data-testid="poll-incomplete">
          <i>Some votes couldn&apos;t be loaded</i>
        </Text>
      )}

      {!ended && (
        <Box justifyContent="SpaceBetween" alignItems="Center" gap="200">
          <Text size="T200" priority="300">
            {undisclosed
              ? 'Results are hidden until the poll ends'
              : `${tally.voters} ${tally.voters === 1 ? 'vote' : 'votes'}`}
          </Text>
          <Box alignItems="Center" gap="300" shrink="No">
            {canEdit && (
              <button type="button" onClick={() => setEditOpen(true)} style={linkButtonStyle}>
                <Text as="span" size="T200" style={{ color: color.Primary.Main }}>
                  Edit
                </Text>
              </button>
            )}
            {canEnd && eventId && (
              <button
                type="button"
                onClick={() => {
                  setEndFailure(undefined);
                  setEndConfirmOpen(true);
                }}
                style={linkButtonStyle}
              >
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
          showHidden={showHidden}
          edit={{ eventId, content }}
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
              <Announced>
                {endFailure && (
                  <Text size="T300" style={{ ...wrappingTextStyle, color: color.Critical.Main }}>
                    {endFailure}
                  </Text>
                )}
              </Announced>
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
              <MeantPresses opens>
                <button
                  type="button"
                  onClick={handleEnd}
                  // Not disabled while it is sent: that would take the focus away.
                  aria-disabled={busy || undefined}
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
              </MeantPresses>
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
