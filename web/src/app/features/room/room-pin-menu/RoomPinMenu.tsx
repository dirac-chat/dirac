import React, {
  forwardRef,
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Box,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Menu,
  Scroll,
  Spinner,
  Text,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import * as css from './RoomPinMenu.css';
import { SequenceCard } from '../../../components/sequence-card';
import { VirtualTile } from '../../../components/virtualizer';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import {
  useAccount,
  useCommand,
  useStreamList,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
import { EventItem, Focus } from '../../../../backend/protocol.gen';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import {
  RoomEventSummaryCard,
  useRoomEventSummaryRenderer,
} from '../room-event-summary/RoomEventSummary';
import { PinnedReader, pinnedReader } from './pinnedReads';

const PINNED: Focus = { t: 'pinned' };

type PinnedMessageActionProps = {
  onUnpin: () => Promise<unknown>;
};
function PinnedMessageAction({ onUnpin }: PinnedMessageActionProps) {
  const [unpinState, unpin] = useAsyncCallback(onUnpin);

  const handleUnpinClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    evt.stopPropagation();
    unpin().catch(() => undefined);
  };

  return (
    <IconButton
      variant={unpinState.status === AsyncStatus.Error ? 'Critical' : 'Secondary'}
      size="300"
      radii="Pill"
      onClick={unpinState.status === AsyncStatus.Loading ? undefined : handleUnpinClick}
      aria-disabled={unpinState.status === AsyncStatus.Loading}
      aria-label={unpinState.status === AsyncStatus.Error ? 'Unpinning failed, try again' : 'Unpin'}
      title={unpinState.status === AsyncStatus.Error ? 'Unpinning failed, try again' : undefined}
    >
      {unpinState.status === AsyncStatus.Loading && <Spinner size="100" />}
      {unpinState.status === AsyncStatus.Error && <Icon src={Icons.Warning} size="100" />}
      {unpinState.status !== AsyncStatus.Loading && unpinState.status !== AsyncStatus.Error && (
        <Icon src={Icons.Cross} size="100" />
      )}
    </IconButton>
  );
}

type RoomPinMenuProps = {
  roomId: string;
  /** The pinned events, the one pinned first first. */
  pinnedEventIds: string[];
  canPinEvent: boolean;
  /** Whether the room is a direct chat, where every name has a color of its own. */
  direct: boolean;
  requestClose: () => void;
};

/**
 * A pinned message as the pinned timeline has it: loading (`undefined`), or
 * missing (`null`). The timeline loads only the newest pins, as many as the
 * SDK does at once; an older one is read on its own when its card is shown,
 * as it reads now, through the menu's `reader`.
 */
function usePinnedItem(
  reader: PinnedReader<EventItem | null>,
  eventId: string,
  streamed: EventItem | null | undefined
): EventItem | null | undefined {
  // What was read is shown only for the event it was read for.
  const [alone, setAlone] = useState<{ eventId: string; item: EventItem | null }>();
  useEffect(() => {
    if (streamed !== null) return undefined;
    let current = true;
    const { result, cancel } = reader.read(eventId);
    result.then(
      (item) => current && setAlone({ eventId, item }),
      () => current && setAlone({ eventId, item: null })
    );
    return () => {
      current = false;
      cancel();
    };
  }, [reader, eventId, streamed]);
  if (streamed !== null) return streamed;
  return alone?.eventId === eventId ? alone.item : undefined;
}

type PinnedCardProps = {
  reader: PinnedReader<EventItem | null>;
  eventId: string;
  streamed: EventItem | null | undefined;
  renderer: ReturnType<typeof useRoomEventSummaryRenderer>;
  onOpen: (threadRootId?: string) => void;
  action?: React.ReactNode;
};
function PinnedCard({ reader, eventId, streamed, renderer, onOpen, action }: PinnedCardProps) {
  const item = usePinnedItem(reader, eventId, streamed);
  return <RoomEventSummaryCard item={item} renderer={renderer} onOpen={onOpen} action={action} />;
}

export const RoomPinMenu = forwardRef<HTMLDivElement, RoomPinMenuProps>(
  ({ roomId, pinnedEventIds, canPinEvent, direct, requestClose }, ref) => {
    const account = useAccount();
    const command = useCommand();
    const { navigateRoom } = useRoomNavigate();
    const renderer = useRoomEventSummaryRenderer(roomId, direct);
    const scrollRef = useRef<HTMLDivElement>(null);

    // The backend loads the pinned events themselves, wherever in the room's
    // history they are.
    const params = useMemo(() => ({ roomId, focus: PINNED, showHidden: false }), [roomId]);
    const items = useStreamList('timeline', params, account);
    const status = useStreamStatus('timeline', params, account);
    const byEventId = useMemo(() => {
      const events = new Map<string, EventItem>();
      items.forEach((item) => {
        if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
      });
      return events;
    }, [items]);
    // The latest pin comes first.
    const newestFirst = useMemo(() => Array.from(pinnedEventIds).reverse(), [pinnedEventIds]);
    // Pins the timeline did not load, read on their own while the menu is open.
    // They are read again when a message of the room is deleted or edited
    // (the pin, or the message it answers, may be one), also while a read is
    // under way, and when the users the account ignores change: nothing of
    // theirs is shown, all of it again once they are no longer ignored. A
    // card keeps what it shows until its new read is in.
    const ignoredKey = useIgnoredUsers().join('\n');
    const eventChanges = useStreamValue('eventChanges', { roomId }, account);
    const changesKey = eventChanges ? `${eventChanges.seq}:${eventChanges.missed}` : '';
    const reader = useMemo(
      () => pinnedReader((eventId: string) => command('event.item', { roomId, eventId })),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [command, roomId, ignoredKey, changesKey]
    );
    useEffect(() => () => reader.close(), [reader]);

    const virtualizer = useVirtualizer({
      count: newestFirst.length,
      getItemKey: (index) => newestFirst[index] ?? index,
      getScrollElement: () => scrollRef.current,
      estimateSize: () => 75,
      overscan: 4,
    });

    // Unpins one at a time, each from the list as the room has it then, less
    // what this menu already unpinned that sync has not brought back yet.
    // Once sync shows an unpin, it is forgotten: a pin someone adds back
    // afterwards stays.
    const unpinned = useRef(new Set<string>());
    const syncedPins = useRef(pinnedEventIds);
    syncedPins.current = pinnedEventIds;
    useEffect(() => {
      const pins = new Set(pinnedEventIds);
      unpinned.current.forEach((id) => {
        if (!pins.has(id)) unpinned.current.delete(id);
      });
    }, [pinnedEventIds]);
    const unpinQueue = useRef<Promise<unknown>>(Promise.resolve());
    const unpin = useCallback(
      (eventId: string) => {
        const run = async () => {
          const [state] = await command('room.getState', {
            roomId,
            type: 'm.room.pinned_events',
            stateKey: '',
          });
          const current = (state as { content?: { pinned?: unknown } } | undefined)?.content
            ?.pinned;
          const pinned = (Array.isArray(current) ? current : pinnedEventIds).filter(
            (id): id is string =>
              typeof id === 'string' && id !== eventId && !unpinned.current.has(id)
          );
          await command('room.setState', {
            roomId,
            type: 'm.room.pinned_events',
            stateKey: '',
            content: { pinned },
          });
          if (syncedPins.current.includes(eventId)) unpinned.current.add(eventId);
        };
        const next = unpinQueue.current.then(run, run);
        unpinQueue.current = next.catch(() => undefined);
        return next;
      },
      [command, roomId, pinnedEventIds]
    );

    const handleOpen = (eventId: string, threadRootId?: string) => {
      navigateRoom(roomId, eventId, undefined, threadRootId);
      requestClose();
    };

    return (
      <Menu ref={ref} className={css.PinMenu} data-testid="pin-menu">
        <Box grow="Yes" direction="Column">
          <Header className={css.PinMenuHeader} size="500">
            <Box grow="Yes">
              <Text size="H5">Pinned Messages</Text>
            </Box>
            <Box shrink="No">
              <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} size="400" />
              </IconButton>
            </Box>
          </Header>
          <Box grow="Yes">
            <Scroll ref={scrollRef} size="300" hideTrack visibility="Hover">
              <Box className={css.PinMenuContent} direction="Column" gap="100">
                {newestFirst.length > 0 ? (
                  <div
                    style={{
                      position: 'relative',
                      height: virtualizer.getTotalSize(),
                    }}
                  >
                    {virtualizer.getVirtualItems().map((vItem) => {
                      const eventId = newestFirst[vItem.index];
                      if (!eventId) return null;
                      // Loading until the stream has what it found; then, or
                      // when it ended without, an event it did not load is
                      // read on its own.
                      const item =
                        byEventId.get(eventId) ?? (status === 'loading' ? undefined : null);

                      return (
                        <VirtualTile
                          virtualItem={vItem}
                          style={{ paddingBottom: config.space.S200 }}
                          ref={virtualizer.measureElement}
                          key={eventId}
                        >
                          <SequenceCard
                            style={{ padding: config.space.S400, borderRadius: config.radii.R300 }}
                            variant="SurfaceVariant"
                            direction="Column"
                            data-event-id={eventId}
                          >
                            <PinnedCard
                              reader={reader}
                              eventId={eventId}
                              streamed={item}
                              renderer={renderer}
                              onOpen={(threadRootId) => handleOpen(eventId, threadRootId)}
                              action={
                                canPinEvent ? (
                                  <PinnedMessageAction onUnpin={() => unpin(eventId)} />
                                ) : undefined
                              }
                            />
                          </SequenceCard>
                        </VirtualTile>
                      );
                    })}
                  </div>
                ) : (
                  <Box
                    className={ContainerColor({ variant: 'SurfaceVariant' })}
                    style={{
                      marginBottom: config.space.S200,
                      padding: `${config.space.S700} ${config.space.S400} ${toRem(60)}`,
                      borderRadius: config.radii.R300,
                    }}
                    grow="Yes"
                    direction="Column"
                    gap="400"
                    justifyContent="Center"
                    alignItems="Center"
                  >
                    <Icon src={Icons.Pin} size="600" />
                    <Box
                      style={{ maxWidth: toRem(300) }}
                      direction="Column"
                      gap="200"
                      alignItems="Center"
                    >
                      <Text size="H4" align="Center">
                        No Pinned Messages
                      </Text>
                      <Text size="T400" align="Center">
                        Users with sufficient power level can pin a messages from its context menu.
                      </Text>
                    </Box>
                  </Box>
                )}
              </Box>
            </Scroll>
          </Box>
        </Box>
      </Menu>
    );
  }
);
