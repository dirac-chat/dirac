import React, {
  FormEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useId,
} from 'react';
import {
  Box,
  Text,
  Icon,
  Icons,
  IconButton,
  Chip,
  Scroll,
  config,
  TextArea as TextAreaComponent,
  color,
  Spinner,
  Button,
} from 'folds';
import { useAccount, useCommand, useStreamItem, useStreamStatus } from '../../../../backend/hooks';
import type { EventIdResult } from '../../../../backend/protocol.gen';
import { useSendRoomState, useSettingsPermissions, useSettingsRoom } from '../settingsRoom';
import { DeveloperStateEvent, isEventContent } from './developerData';
import { Page, PageHeader } from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { TextViewerContent } from '../../../components/text-viewer';
import { useAlive } from '../../../hooks/useAlive';
import { Cursor } from '../../../plugins/text-area';
import {
  AsyncStatus,
  useAsyncCallback,
  lastData,
  useAsyncCallbackValue,
} from '../../../hooks/useAsyncCallback';
import { syntaxErrorPosition } from '../../../utils/dom';
import { SettingTile } from '../../../components/setting-tile';
import { SequenceCardStyle } from '../styles.css';
import { useTextAreaCodeEditor } from '../../../hooks/useTextAreaCodeEditor';

const EDITOR_INTENT_SPACE_COUNT = 2;

type StateEventEditProps = {
  type: string;
  stateKey: string;
  content: object;
  onSave: (eventId: string) => void;
  requestClose: () => void;
};
function StateEventEdit({ type, stateKey, content, onSave, requestClose }: StateEventEditProps) {
  const id = useId();
  const sendState = useSendRoomState();
  const alive = useAlive();

  const defaultContentStr = useMemo(
    () => JSON.stringify(content, undefined, EDITOR_INTENT_SPACE_COUNT),
    [content]
  );

  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const [jsonError, setJSONError] = useState<SyntaxError>();
  const { handleKeyDown, operations, getTarget } = useTextAreaCodeEditor(
    textAreaRef,
    EDITOR_INTENT_SPACE_COUNT
  );

  const [submitState, submit] = useAsyncCallback<EventIdResult, Error, [object]>(
    useCallback((c) => sendState(type, c, stateKey), [sendState, type, stateKey])
  );
  const submitting = submitState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (submitting) return;

    const target = evt.target as HTMLFormElement | undefined;
    const contentTextArea = target?.contentTextArea as HTMLTextAreaElement | undefined;
    if (!contentTextArea) return;

    const contentStr = contentTextArea.value.trim();

    let parsedContent: unknown;
    try {
      parsedContent = JSON.parse(contentStr);
    } catch (e) {
      setJSONError(e as SyntaxError);
      return;
    }
    if (!isEventContent(parsedContent)) {
      setJSONError(new SyntaxError('Event content must be a JSON object.'));
      return;
    }
    setJSONError(undefined);
    if (defaultContentStr === JSON.stringify(parsedContent, null, EDITOR_INTENT_SPACE_COUNT)) {
      return;
    }

    submit(parsedContent)
      .then(({ eventId }) => {
        if (alive()) onSave(eventId);
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    if (jsonError) {
      const errorPosition = syntaxErrorPosition(jsonError, getTarget().value) ?? 0;
      const cursor = new Cursor(errorPosition, errorPosition, 'none');
      operations.select(cursor);
      getTarget()?.focus();
    }
  }, [jsonError, operations, getTarget]);

  return (
    <Box
      as="form"
      onSubmit={handleSubmit}
      grow="Yes"
      style={{ padding: config.space.S400 }}
      direction="Column"
      gap="400"
      aria-disabled={submitting}
    >
      <Box shrink="No" direction="Column" gap="100">
        <Text size="L400">State Event</Text>
        <SequenceCard
          className={SequenceCardStyle}
          variant="SurfaceVariant"
          direction="Column"
          gap="400"
        >
          <SettingTile
            title={type}
            description={stateKey}
            after={
              <Box gap="200">
                <Button
                  variant="Success"
                  size="300"
                  radii="300"
                  type="submit"
                  disabled={submitting}
                  before={submitting && <Spinner variant="Primary" fill="Solid" size="300" />}
                >
                  <Text size="B300">Save</Text>
                </Button>
                <Button
                  variant="Secondary"
                  fill="Soft"
                  size="300"
                  radii="300"
                  onClick={requestClose}
                  disabled={submitting}
                >
                  <Text size="B300">Cancel</Text>
                </Button>
              </Box>
            }
          />
        </SequenceCard>

        {submitState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{submitState.error.message}</b>
          </Text>
        )}
      </Box>
      <Box grow="Yes" direction="Column" gap="100">
        <Box shrink="No">
          <Text id={`${id}content`} size="L400">
            JSON Content
          </Text>
        </Box>
        <TextAreaComponent
          aria-labelledby={`${id}content`}
          ref={textAreaRef}
          name="contentTextArea"
          style={{ fontFamily: 'monospace' }}
          onKeyDown={handleKeyDown}
          defaultValue={defaultContentStr}
          resize="None"
          spellCheck="false"
          required
          readOnly={submitting}
        />
        {jsonError && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>
              {jsonError.name}: {jsonError.message}
            </b>
          </Text>
        )}
      </Box>
    </Box>
  );
}

type StateEventViewProps = {
  content: object;
  eventJSONStr: string;
  onEditContent?: (content: object) => void;
};
function StateEventView({ content, eventJSONStr, onEditContent }: StateEventViewProps) {
  return (
    <Box direction="Column" style={{ padding: config.space.S400 }} gap="400">
      <Box grow="Yes" direction="Column" gap="100">
        <Box gap="200" alignItems="End">
          <Box grow="Yes">
            <Text size="L400">State Event</Text>
          </Box>
          {onEditContent && (
            <Box shrink="No" gap="200">
              <Chip
                variant="Secondary"
                fill="Soft"
                radii="300"
                outlined
                onClick={() => onEditContent(content)}
              >
                <Text size="B300">Edit</Text>
              </Chip>
            </Box>
          )}
        </Box>
        <SequenceCard variant="SurfaceVariant">
          <Scroll visibility="Always" size="300" hideTrack>
            <TextViewerContent
              size="T300"
              style={{
                padding: `${config.space.S300} ${config.space.S100} ${config.space.S300} ${config.space.S300}`,
              }}
              text={eventJSONStr}
              langName="JSON"
            />
          </Scroll>
        </SequenceCard>
      </Box>
    </Box>
  );
}

type StateEventEditorProps = {
  event: DeveloperStateEvent;
  requestClose: () => void;
};

export function StateEventEditor({ event, requestClose }: StateEventEditorProps) {
  const account = useAccount();
  const command = useCommand();
  const { roomId } = useSettingsRoom();
  const { type, state_key: stateKey } = event;
  const params = { roomId, type };
  const current = useStreamItem('roomState', params, account, stateKey);
  const status = useStreamStatus('roomState', params, account);
  const permissions = useSettingsPermissions();
  const canEdit = permissions.stateEvent(type, account);
  const [editContent, setEditContent] = useState<object>();
  const [savedId, setSavedId] = useState<string>();
  const currentId = current?.eventId;

  useEffect(() => {
    if (savedId && currentId === savedId) setSavedId(undefined);
  }, [currentId, savedId]);

  const [source] = useAsyncCallbackValue(
    useCallback(async () => {
      if (!currentId || currentId === event.event_id) return undefined;
      const raw = await command('event.raw', { roomId, eventId: currentId });
      return isEventContent(raw) ? { eventId: currentId, raw } : undefined;
    }, [command, currentId, event.event_id, roomId])
  );
  const raw = lastData(source);
  const eventJSONStr = current
    ? JSON.stringify(
        {
          ...(currentId === event.event_id ? event : undefined),
          ...(raw?.eventId === currentId ? raw?.raw : undefined),
          type,
          state_key: stateKey,
          event_id: current.eventId,
          sender: current.sender,
          origin_server_ts: current.ts,
          content: current.content,
        },
        null,
        EDITOR_INTENT_SPACE_COUNT
      )
    : '';

  const handleCloseEdit = useCallback(() => setEditContent(undefined), []);
  const handleSave = useCallback((eventId: string) => {
    setSavedId(eventId);
    setEditContent(undefined);
  }, []);

  return (
    <Page>
      <PageHeader outlined={false} balance>
        <Box alignItems="Center" grow="Yes" gap="200">
          <Box alignItems="Inherit" grow="Yes" gap="200">
            <Chip
              size="500"
              radii="Pill"
              onClick={requestClose}
              before={<Icon size="100" src={Icons.ArrowLeft} />}
            >
              <Text size="T300">Developer Tools</Text>
            </Chip>
          </Box>
          <Box shrink="No">
            <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes" direction="Column">
        {editContent ? (
          <StateEventEdit
            type={type}
            stateKey={stateKey}
            content={editContent}
            onSave={handleSave}
            requestClose={handleCloseEdit}
          />
        ) : null}
        {!editContent && current && !savedId && status === 'ready' && (
          <StateEventView
            content={isEventContent(current.content) ? current.content : {}}
            onEditContent={canEdit && isEventContent(current.content) ? setEditContent : undefined}
            eventJSONStr={eventJSONStr}
          />
        )}
        {!editContent && (!current || savedId || status !== 'ready') && (
          <Box gap="200" alignItems="Center" style={{ padding: config.space.S400 }}>
            {status !== 'ended' && <Spinner variant="Primary" fill="Solid" size="300" />}
            <Text size="T300" role="status">
              {status === 'ended'
                ? 'State is unavailable. Reopen this event to try again.'
                : 'Refreshing state…'}
            </Text>
          </Box>
        )}
      </Box>
    </Page>
  );
}
