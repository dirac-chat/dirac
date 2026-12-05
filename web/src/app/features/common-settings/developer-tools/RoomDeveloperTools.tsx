import React, { useCallback, useState } from 'react';
import {
  Box,
  Text,
  Icon,
  Icons,
  Scroll,
  Switch,
  Button,
  MenuItem,
  Spinner,
  config,
  color,
} from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { copyToClipboard } from '../../../utils/dom';
import { useCommand } from '../../../../backend/hooks';
import { useSettingsRoom } from '../settingsRoom';
import { AsyncStatus, useAsyncCallbackValue } from '../../../hooks/useAsyncCallback';
import { StateEventEditor } from './StateEventEditor';
import { SendRoomEvent } from './SendRoomEvent';
import { CutoutCard } from '../../../components/cutout-card';
import { AccountDataEditor } from './AccountDataEditor';
import { AccountDataList } from './AccountDataList';
import { readDeveloperState } from './developerData';
import { useDeveloperAccountData } from './useDeveloperAccountData';
import type { DeveloperStateEvent } from './developerData';

type DeveloperToolsProps = {
  requestClose: () => void;
};
export function RoomDeveloperTools({ requestClose }: DeveloperToolsProps) {
  const [developerTools, setDeveloperTools] = useSetting(settingsAtom, 'developerTools');
  const command = useCommand();
  const { roomId } = useSettingsRoom();

  const [expandState, setExpandState] = useState(false);
  const [expandStateType, setExpandStateType] = useState<string>();
  const [openStateEvent, setOpenStateEvent] = useState<DeveloperStateEvent>();
  const [composeEvent, setComposeEvent] = useState<{ type?: string; stateKey?: string }>();

  const [expandAccountData, setExpandAccountData] = useState(false);
  const [accountDataType, setAccountDataType] = useState<string | null>();

  const [roomState, reloadState] = useAsyncCallbackValue(
    useCallback(
      async () => (developerTools && expandState ? readDeveloperState(command, roomId) : undefined),
      [command, developerTools, expandState, roomId]
    )
  );
  const { list: accountData, save: submitAccountData } = useDeveloperAccountData(
    developerTools && expandAccountData,
    roomId
  );
  const state = roomState.status === AsyncStatus.Success ? roomState.data : undefined;
  const data = accountData.status === AsyncStatus.Success ? accountData.data : undefined;

  const handleStateSaved = useCallback(() => {
    reloadState()
      .then((latest) => {
        setOpenStateEvent((event) =>
          event ? latest?.get(event.type)?.get(event.state_key) ?? event : undefined
        );
      })
      .catch(() => undefined);
  }, [reloadState]);

  const handleClose = useCallback(() => {
    setOpenStateEvent(undefined);
    setComposeEvent(undefined);
    setAccountDataType(undefined);
  }, []);

  if (accountDataType !== undefined) {
    return (
      <AccountDataEditor
        type={accountDataType ?? undefined}
        content={accountDataType ? data?.get(accountDataType) : undefined}
        submitChange={submitAccountData}
        requestClose={handleClose}
      />
    );
  }

  if (composeEvent) {
    return (
      <SendRoomEvent
        {...composeEvent}
        onSent={composeEvent.stateKey !== undefined ? handleStateSaved : undefined}
        requestClose={handleClose}
      />
    );
  }

  if (openStateEvent) {
    return (
      <StateEventEditor
        event={openStateEvent}
        onSaved={handleStateSaved}
        requestClose={handleClose}
      />
    );
  }

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Developer Tools
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <Box direction="Column" gap="700">
              <Box direction="Column" gap="100">
                <Text size="L400">Options</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Enable Developer Tools"
                    after={
                      <Switch
                        variant="Primary"
                        aria-label="Enable Developer Tools"
                        value={developerTools}
                        onChange={setDeveloperTools}
                      />
                    }
                  />
                </SequenceCard>
                {developerTools && (
                  <SequenceCard
                    className={SequenceCardStyle}
                    variant="SurfaceVariant"
                    direction="Column"
                    gap="400"
                  >
                    <SettingTile
                      title="Room ID"
                      description={`Copy room ID to clipboard. ("${roomId}")`}
                      after={
                        <Button
                          onClick={() => copyToClipboard(roomId)}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                        >
                          <Text size="B300">Copy</Text>
                        </Button>
                      }
                    />
                  </SequenceCard>
                )}
              </Box>

              {developerTools && (
                <Box direction="Column" gap="100">
                  <Text size="L400">Data</Text>

                  <SequenceCard
                    className={SequenceCardStyle}
                    variant="SurfaceVariant"
                    direction="Column"
                    gap="400"
                  >
                    <SettingTile
                      title="New Message Event"
                      description="Create and send a new message event within the room."
                      after={
                        <Button
                          onClick={() => setComposeEvent({})}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                        >
                          <Text size="B300">Compose</Text>
                        </Button>
                      }
                    />
                  </SequenceCard>
                  <SequenceCard
                    className={SequenceCardStyle}
                    variant="SurfaceVariant"
                    direction="Column"
                    gap="400"
                  >
                    <SettingTile
                      title="Room State"
                      description="State events of the room."
                      after={
                        <Button
                          onClick={() => setExpandState(!expandState)}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                          before={
                            <Icon
                              src={expandState ? Icons.ChevronTop : Icons.ChevronBottom}
                              size="100"
                              filled
                            />
                          }
                        >
                          <Text size="B300">{expandState ? 'Collapse' : 'Expand'}</Text>
                        </Button>
                      }
                    />
                    {expandState && roomState.status === AsyncStatus.Loading && (
                      <Spinner variant="Primary" fill="Solid" size="300" />
                    )}
                    {expandState && roomState.status === AsyncStatus.Error && (
                      <Text role="alert" size="T200">
                        {roomState.error instanceof Error
                          ? roomState.error.message
                          : String(roomState.error)}
                      </Text>
                    )}
                    {expandState && state && (
                      <Box direction="Column" gap="100">
                        <Box justifyContent="SpaceBetween">
                          <Text size="L400">Events</Text>
                          <Text size="L400">Total: {state.size}</Text>
                        </Box>
                        <CutoutCard>
                          <MenuItem
                            onClick={() => setComposeEvent({ stateKey: '' })}
                            variant="Surface"
                            fill="None"
                            size="300"
                            radii="0"
                            before={<Icon size="50" src={Icons.Plus} />}
                          >
                            <Box grow="Yes">
                              <Text size="T200" truncate>
                                Add New
                              </Text>
                            </Box>
                          </MenuItem>
                          {Array.from(state.keys())
                            .sort()
                            .map((eventType) => {
                              const expanded = eventType === expandStateType;
                              const stateKeyToEvents = state.get(eventType);
                              if (!stateKeyToEvents) return null;

                              return (
                                <Box id={eventType} key={eventType} direction="Column" gap="100">
                                  <MenuItem
                                    onClick={() =>
                                      setExpandStateType(expanded ? undefined : eventType)
                                    }
                                    variant="Surface"
                                    fill="None"
                                    size="300"
                                    radii="0"
                                    before={
                                      <Icon
                                        size="50"
                                        src={expanded ? Icons.ChevronBottom : Icons.ChevronRight}
                                      />
                                    }
                                    after={<Text size="L400">{stateKeyToEvents.size}</Text>}
                                  >
                                    <Box grow="Yes">
                                      <Text size="T200" truncate>
                                        {eventType}
                                      </Text>
                                    </Box>
                                  </MenuItem>
                                  {expanded && (
                                    <div
                                      style={{
                                        marginLeft: config.space.S400,
                                        borderLeft: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
                                      }}
                                    >
                                      <MenuItem
                                        onClick={() =>
                                          setComposeEvent({ type: eventType, stateKey: '' })
                                        }
                                        variant="Surface"
                                        fill="None"
                                        size="300"
                                        radii="0"
                                        before={<Icon size="50" src={Icons.Plus} />}
                                      >
                                        <Box grow="Yes">
                                          <Text size="T200" truncate>
                                            Add New
                                          </Text>
                                        </Box>
                                      </MenuItem>
                                      {[...stateKeyToEvents.keys()].sort().map((stateKey) => (
                                        <MenuItem
                                          onClick={() =>
                                            setOpenStateEvent(stateKeyToEvents.get(stateKey))
                                          }
                                          key={stateKey}
                                          variant="Surface"
                                          fill="None"
                                          size="300"
                                          radii="0"
                                          after={<Icon size="50" src={Icons.ChevronRight} />}
                                        >
                                          <Box grow="Yes">
                                            <Text size="T200" truncate>
                                              {stateKey ? `"${stateKey}"` : 'Default'}
                                            </Text>
                                          </Box>
                                        </MenuItem>
                                      ))}
                                    </div>
                                  )}
                                </Box>
                              );
                            })}
                        </CutoutCard>
                      </Box>
                    )}
                  </SequenceCard>
                  <AccountDataList
                    title="Account Data"
                    description="Private personalization data stored within room."
                    data={accountData}
                    expand={expandAccountData}
                    onExpandToggle={setExpandAccountData}
                    onSelect={setAccountDataType}
                  />
                </Box>
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
