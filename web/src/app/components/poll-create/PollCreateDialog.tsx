import React, { useEffect, useMemo, useRef, useState, useId } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import {
  Box,
  Text,
  Icon,
  IconButton,
  Icons,
  Button,
  Input,
  Switch,
  Spinner,
  Line,
  Modal,
  Overlay,
  OverlayBackdrop,
  config,
  color,
} from 'folds';
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import { attachClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import type { Edge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/types';
import { OverlayCenter } from '../OverlayCenter';
import { DialogTrap } from '../DialogTrap';
import { SettingsHeaderClose } from '../SettingsHeaderClose';
import { Page, PageHeader } from '../page/Page';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { Announced } from '../Announced';
import { FullScreenView } from '../FullScreenView';
import { useConnected } from '../../state/hooks/connectionState';
import { useCommand } from '../../../backend/hooks';
import { Focus, JsonValue } from '../../../backend/protocol.gen';
import {
  POLL_REFUSED,
  POLL_START_TYPE,
  STABLE_POLL_START_TYPE,
  useCanStartPoll,
} from './pollPermission';
import { pollAnswerIds } from './pollAnswers';
import { pollEditEvent, pollStartEvent, readPollStart } from '../../utils/pollContent';
import { shownHeight } from '../../styles/shownHeight';
import { belongsToComposing } from '../../utils/keyboard';

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 20;

/** An answer being written; in a change, also the answer of the poll it started as. */
type PollOption = { id: string; text: string; answerId?: string; originalText?: string };

type DragData = { optionId: string; index: number };

function reorder(list: PollOption[], from: number, to: number, edge: Edge | null): PollOption[] {
  if (from === to) return list;
  const desired = edge === 'bottom' ? to + 1 : to;
  const result = [...list];
  const [moved] = result.splice(from, 1);
  const insertIndex = Math.max(0, Math.min(result.length, from < desired ? desired - 1 : desired));
  result.splice(insertIndex, 0, moved);
  return result;
}

type OptionRowProps = {
  option: PollOption;
  index: number;
  canRemove: boolean;
  disabled: boolean;
  onChange: (id: string, value: string) => void;
  onRemove: (id: string) => void;
  onEnter: () => void;
};

function OptionRow({
  option,
  index,
  canRemove,
  disabled,
  onChange,
  onRemove,
  onEnter,
}: OptionRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dropEdge, setDropEdge] = useState<Edge | null>(null);

  useEffect(() => {
    const el = rowRef.current;
    if (!el) return undefined;
    const data: DragData = { optionId: option.id, index };
    return combine(
      draggable({
        element: el,
        dragHandle: handleRef.current ?? undefined,
        getInitialData: () => ({ ...data }),
        onDragStart: () => setDragging(true),
        onDrop: () => setDragging(false),
      }),
      dropTargetForElements({
        element: el,
        getData: ({ input, element }) =>
          attachClosestEdge({ ...data }, { input, element, allowedEdges: ['top', 'bottom'] }),
        canDrop: ({ source }) => 'optionId' in source.data,
        onDrag: ({ self }) => setDropEdge(extractClosestEdge(self.data)),
        onDragLeave: () => setDropEdge(null),
        onDrop: () => setDropEdge(null),
      })
    );
  }, [option.id, index]);

  return (
    <Box
      ref={rowRef}
      direction="Row"
      gap="100"
      alignItems="Center"
      style={{
        opacity: dragging ? 0.4 : 1,
        borderTop: dropEdge === 'top' ? `2px solid ${color.Primary.Main}` : '2px solid transparent',
        borderBottom:
          dropEdge === 'bottom' ? `2px solid ${color.Primary.Main}` : '2px solid transparent',
      }}
    >
      <Box
        ref={handleRef}
        alignItems="Center"
        justifyContent="Center"
        style={{ cursor: 'grab', flexShrink: 0, color: color.SurfaceVariant.OnContainer }}
        title="Drag to reorder"
      >
        <Icon size="50" src={Icons.VerticalDots} />
      </Box>
      <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
        <Input
          variant="SurfaceVariant"
          size="400"
          radii="300"
          style={{ width: '100%' }}
          placeholder={`Option ${index + 1}`}
          value={option.text}
          disabled={disabled}
          autoComplete="off"
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(option.id, e.target.value)}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === 'Enter' && !belongsToComposing(e.nativeEvent)) {
              e.preventDefault();
              onEnter();
            }
          }}
        />
      </Box>
      {canRemove && (
        <IconButton
          size="300"
          radii="300"
          disabled={disabled}
          onClick={() => onRemove(option.id)}
          aria-label={`Remove option ${index + 1}`}
        >
          <Icon src={Icons.Cross} size="100" />
        </IconButton>
      )}
    </Box>
  );
}

type PollCreateDialogProps = {
  roomId: string;
  /** The timeline the poll goes to: the room's, or a thread. */
  focus: Focus;
  showHidden: boolean;
  onClose: () => void;
  /** A new poll was sent (not a change of one). */
  onSent?: () => void;
  /** What a new poll asks at first. */
  question?: string;
  /**
   * When set, the dialog changes this poll that was sent, showing what it
   * asks now: the content of its latest edit. The backend refuses the
   * change if the poll ended or someone voted meanwhile.
   */
  edit?: {
    eventId: string;
    content: Record<string, unknown>;
  };
};

export function PollCreateDialog({
  roomId,
  focus,
  showHidden,
  onClose,
  onSent,
  question: firstQuestion = '',
  edit,
}: PollCreateDialogProps) {
  const labelId = useId();
  const command = useCommand();
  const editing = !!edit;
  const idRef = useRef(0);
  const makeOption = (text = ''): PollOption => {
    idRef.current += 1;
    return { id: `o${idRef.current}`, text };
  };

  const initial = useMemo(
    () => {
      if (!edit) {
        return {
          question: firstQuestion,
          options: [makeOption(), makeOption()],
          answerIds: [] as string[],
          multiAnswer: false,
          maxSelections: MIN_OPTIONS,
          undisclosed: false,
          stable: false,
        };
      }
      const poll = readPollStart(edit.content);
      const answers = poll?.answers ?? [];
      const max = poll?.maxSelections ?? 1;
      return {
        question: poll?.question ?? '',
        options:
          answers.length >= MIN_OPTIONS
            ? answers.map(({ id, text }) => ({
                ...makeOption(text),
                answerId: id,
                originalText: text,
              }))
            : [makeOption(), makeOption()],
        answerIds: answers.map(({ id }) => id),
        multiAnswer: max > 1,
        maxSelections: Math.max(MIN_OPTIONS, max),
        undisclosed: poll?.undisclosed ?? false,
        stable: poll?.stable ?? false,
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  // Checked again when Create is pressed: the right can be taken away while
  // the dialog is open, and the homeserver would refuse the poll only after
  // the dialog had closed. A change goes in the form its poll was sent in.
  const canPoll = useCanStartPoll(
    roomId,
    initial.stable ? STABLE_POLL_START_TYPE : POLL_START_TYPE
  );

  const [question, setQuestion] = useState(initial.question);
  const [options, setOptions] = useState<PollOption[]>(initial.options);
  const [multiAnswer, setMultiAnswer] = useState(initial.multiAnswer);
  const [maxSelections, setMaxSelections] = useState(initial.maxSelections);
  const [undisclosed, setUndisclosed] = useState(initial.undisclosed);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const connected = useConnected();

  useModalHistoryClose('poll-create', onClose);

  useEffect(
    () =>
      monitorForElements({
        canMonitor: ({ source }) => 'optionId' in source.data,
        onDrop: ({ source, location }) => {
          const target = location.current.dropTargets[0];
          if (!target) return;
          const from = (source.data as unknown as DragData).index;
          const to = (target.data as unknown as DragData).index;
          const edge = extractClosestEdge(target.data);
          setOptions((prev) => reorder(prev, from, to, edge));
        },
      }),
    []
  );

  const filledCount = options.filter((o) => o.text.trim() !== '').length;
  const effectiveMax = Math.min(
    Math.max(MIN_OPTIONS, maxSelections),
    Math.max(MIN_OPTIONS, filledCount)
  );

  const addOption = () => {
    setOptions((prev) => (prev.length >= MAX_OPTIONS ? prev : [...prev, makeOption()]));
  };
  const removeOption = (id: string) => {
    setOptions((prev) => (prev.length <= MIN_OPTIONS ? prev : prev.filter((o) => o.id !== id)));
  };
  const updateOption = (id: string, value: string) => {
    setOptions((prev) => prev.map((o) => (o.id === id ? { ...o, text: value } : o)));
  };

  // Offline the dialog stays fully editable; only the submit is withheld, so
  // nothing typed here is lost waiting for the connection to come back.
  const canSubmit =
    question.trim() !== '' && filledCount >= MIN_OPTIONS && !sending && connected && canPoll;

  const handleSubmit = async () => {
    if (!canSubmit) return;

    const filled = options.filter((o) => o.text.trim() !== '');
    const filledOptions = filled.map((o) => o.text.trim());
    const ids = pollAnswerIds(filled, initial.answerIds);
    const answers = filledOptions.map((text, i) => ({ id: ids[i], text }));
    const fallbackText = `${question.trim()}\n${filledOptions
      .map((o, i) => `${i + 1}. ${o}`)
      .join('\n')}`;
    const poll = {
      question: question.trim(),
      answers,
      maxSelections: multiAnswer ? Math.min(effectiveMax, filledOptions.length) : 1,
      undisclosed,
    };
    // A change is a new poll start that replaces the first, in the form the
    // poll was sent in: clients that know edits show what it holds, others
    // the poll as it was.
    const event = edit
      ? pollEditEvent(edit.eventId, poll, fallbackText, initial.stable)
      : pollStartEvent(poll, fallbackText, false);

    setSending(true);
    setRefusal(undefined);
    try {
      await command('timeline.send', {
        roomId,
        // A poll goes to the room's main timeline, also when it is made from
        // a thread, as in v1.9.3.
        focus: focus.t === 'thread' ? { t: 'live' } : focus,
        showHidden,
        eventType: event.eventType,
        content: event.content as JsonValue,
      });
      onClose();
      if (!edit) onSent?.();
    } catch (error) {
      // What was written stays, with why it wasn't sent: the poll ended or
      // someone voted while the dialog was open, or sending was refused.
      setRefusal(
        error instanceof Error && error.message
          ? error.message
          : 'The poll could not be sent. Try again.'
      );
      setSending(false);
    }
  };

  const sectionLabelStyle: React.CSSProperties = { marginBottom: config.space.S100 };
  const fullScreen = useScreenSizeContext() === ScreenSize.Mobile;

  const content = (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200" alignItems="Center">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              {editing ? 'Edit poll' : 'Create poll'}
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={onClose} />
          </Box>
        </Box>
      </PageHeader>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          overflowY: 'auto',
          ...(fullScreen ? { flex: '1 1 0' } : { maxHeight: shownHeight(60) }),
        }}
      >
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Box direction="Column">
            <Text id={`${labelId}question`} size="L400" style={sectionLabelStyle}>
              Question
            </Text>
            <Input
              variant="SurfaceVariant"
              size="500"
              radii="300"
              aria-labelledby={`${labelId}question`}
              placeholder="Ask a question…"
              value={question}
              disabled={sending}
              autoFocus
              autoComplete="off"
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQuestion(e.target.value)}
              onKeyDown={(e: React.KeyboardEvent) => {
                if (!isKeyHotkey('enter', e) || belongsToComposing(e.nativeEvent)) return;
                e.preventDefault();
                handleSubmit();
              }}
            />
          </Box>

          <Box direction="Column" gap="100">
            <Text size="L400" style={sectionLabelStyle}>
              Options
            </Text>
            {options.map((option, index) => (
              <OptionRow
                key={option.id}
                option={option}
                index={index}
                canRemove={options.length > MIN_OPTIONS}
                disabled={sending}
                onChange={updateOption}
                onRemove={removeOption}
                onEnter={addOption}
              />
            ))}
            {options.length < MAX_OPTIONS && (
              <Box>
                <Button
                  variant="Secondary"
                  fill="None"
                  size="300"
                  radii="300"
                  disabled={sending}
                  onClick={addOption}
                  before={<Icon size="100" src={Icons.Plus} />}
                >
                  <Text size="B300">Add option</Text>
                </Button>
              </Box>
            )}
          </Box>

          <Box direction="Column" gap="300">
            <Box direction="Row" alignItems="Center" gap="200">
              <Box grow="Yes" direction="Column">
                <Text id={`${labelId}multiple`} size="T300">
                  Allow multiple answers
                </Text>
                <Text id={`${labelId}multipleHint`} size="T200" priority="300">
                  Let voters pick more than one option
                </Text>
              </Box>
              <Switch
                aria-labelledby={`${labelId}multiple`}
                aria-describedby={`${labelId}multipleHint`}
                value={multiAnswer}
                onChange={setMultiAnswer}
                disabled={sending}
              />
            </Box>

            {multiAnswer && (
              <Box direction="Row" alignItems="Center" gap="200">
                <Box grow="Yes">
                  <Text size="T300">Select up to</Text>
                </Box>
                <Box alignItems="Center" gap="200">
                  <IconButton
                    size="300"
                    radii="Pill"
                    variant="SurfaceVariant"
                    disabled={sending || effectiveMax <= MIN_OPTIONS}
                    onClick={() => setMaxSelections((n) => Math.max(MIN_OPTIONS, n - 1))}
                    aria-label="Decrease"
                  >
                    <Icon src={Icons.Minus} size="100" />
                  </IconButton>
                  <Text size="T400" style={{ minWidth: 16, textAlign: 'center' }}>
                    {effectiveMax}
                  </Text>
                  <IconButton
                    size="300"
                    radii="Pill"
                    variant="SurfaceVariant"
                    disabled={sending || effectiveMax >= Math.max(MIN_OPTIONS, filledCount)}
                    onClick={() =>
                      setMaxSelections((n) => Math.min(Math.max(MIN_OPTIONS, filledCount), n + 1))
                    }
                    aria-label="Increase"
                  >
                    <Icon src={Icons.Plus} size="100" />
                  </IconButton>
                </Box>
              </Box>
            )}

            <Box direction="Row" alignItems="Center" gap="200">
              <Box grow="Yes" direction="Column">
                <Text id={`${labelId}undisclosed`} size="T300">
                  Hide results until poll closes
                </Text>
                <Text id={`${labelId}undisclosedHint`} size="T200" priority="300">
                  Voters won&apos;t see the tally until you end the poll
                </Text>
              </Box>
              <Switch
                aria-labelledby={`${labelId}undisclosed`}
                aria-describedby={`${labelId}undisclosedHint`}
                value={undisclosed}
                onChange={setUndisclosed}
                disabled={sending}
              />
            </Box>
          </Box>
        </Box>
      </div>

      <Line variant="Surface" size="300" />
      <Box
        shrink="No"
        justifyContent="End"
        alignItems="Center"
        gap="200"
        style={{ padding: config.space.S400 }}
      >
        <Announced>
          {!canPoll && (
            <Box grow="Yes">
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {POLL_REFUSED}
              </Text>
            </Box>
          )}
        </Announced>
        {canPoll && !connected && (
          <Box grow="Yes">
            <Text size="T200" style={{ color: color.Warning.Main }}>
              Offline — will reconnect
            </Text>
          </Box>
        )}
        <Announced>
          {refusal && (
            <Box grow="Yes">
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {refusal}
              </Text>
            </Box>
          )}
        </Announced>
        <Button variant="Secondary" fill="Soft" radii="300" onClick={onClose} disabled={sending}>
          <Text size="B400">Cancel</Text>
        </Button>
        <Button
          variant="Primary"
          radii="300"
          onClick={handleSubmit}
          disabled={!canSubmit}
          before={sending ? <Spinner size="200" variant="Primary" fill="Solid" /> : undefined}
        >
          <Text size="B400">{editing ? 'Save' : 'Create poll'}</Text>
        </Button>
      </Box>
    </Page>
  );
  if (fullScreen) {
    return (
      <FullScreenView
        scope="poll"
        variant="Surface"
        label={editing ? 'Edit poll' : 'Create poll'}
        requestClose={onClose}
        manageHistory={false}
      >
        {content}
      </FullScreenView>
    );
  }
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={onClose}>
          <Modal variant="Surface" size="400" flexHeight style={{ maxHeight: shownHeight(90) }}>
            {content}
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
