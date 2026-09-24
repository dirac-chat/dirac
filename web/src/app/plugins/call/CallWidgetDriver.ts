import {
  type Capability,
  type ISendDelayedEventDetails,
  type ISendEventDetails,
  type IReadEventRelationsResult,
  type IRoomEvent,
  WidgetDriver,
  type IWidgetApiErrorResponseDataDetails,
  type ISearchUserDirectoryResult,
  type IGetMediaConfigResult,
  type IRtcTransportsResult,
  OpenIDRequestState,
  SimpleObservable,
  IOpenIDUpdate,
} from 'matrix-widget-api';
import {
  EventType,
  type IContent,
  MatrixError,
  type MatrixEvent,
  Direction,
  type SendDelayedEventResponse,
  type StateEvents,
  type TimelineEvents,
  MatrixClient,
} from 'matrix-js-sdk';
import { getCallCapabilities } from './utils';
import { mxcUrlToHttp } from '../../utils/matrix';
import { IMAGE_MIME_TYPES, normalizeMimeType } from '../../utils/mimeTypes';
import {
  getHomeserverRtcTransports,
  getWellKnownRtcTransports,
  resolveRtcTransports,
} from './rtcTransports';

// Element Call only downloads avatars through the widget API, so serve bounded raster thumbnails.
const AVATAR_THUMBNAIL_SIZE = 400;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Re-types a downloaded avatar with its validated raster image type, rejecting anything
 * else: EC turns the blob into a same-origin `blob:` URL, so e.g. an HTML or SVG body must
 * never get through. Rejecting makes EC fall back to initials.
 */
export const toSafeAvatarBlob = (blob: Blob): Blob => {
  const type = normalizeMimeType(blob.type);
  if (!type || !IMAGE_MIME_TYPES.includes(type)) {
    throw new Error(`Call widget avatar has unsupported type: ${blob.type || 'unknown'}`);
  }
  if (blob.size > AVATAR_MAX_BYTES) throw new Error('Call widget avatar is too large');
  return new Blob([blob], { type });
};

/** Downloads an avatar thumbnail, giving up as soon as it exceeds the size cap. */
const fetchAvatarThumbnail = async (url: string, accessToken: string | null): Promise<Blob> => {
  const response = await fetch(url, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
  });
  if (!response.ok) throw new Error(`Media download failed: ${response.status}`);
  if (Number(response.headers.get('Content-Length')) > AVATAR_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Call widget avatar is too large');
  }
  const type = response.headers.get('Content-Type') ?? '';
  if (!response.body) return new Blob([await response.arrayBuffer()], { type });

  const reader = response.body.getReader();
  const chunks: ArrayBuffer[] = [];
  let bytes = 0;
  try {
    // eslint-disable-next-line no-constant-condition, no-await-in-loop
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > AVATAR_MAX_BYTES) throw new Error('Call widget avatar is too large');
      chunks.push(new Uint8Array(result.value).buffer);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new Blob(chunks, { type });
};

// A MatrixRTC membership with content is a join (a leave has none). EC only sends one once it
// has authenticated with the SFU, so this is how we learn that it connected.
const isJoinMembership = (eventType: string, content: unknown): boolean =>
  (eventType === EventType.GroupCallMemberPrefix || eventType === EventType.RTCMembership) &&
  typeof content === 'object' &&
  content !== null &&
  Object.keys(content).length > 0;

export class CallWidgetDriver extends WidgetDriver {
  private allowedCapabilities: Set<Capability>;

  private readonly mx: MatrixClient;

  public constructor(
    mx: MatrixClient,
    private inRoomId: string,
    private readonly getWellKnown?: () => Record<string, unknown> | undefined,
    private readonly onMembershipSent?: () => void
  ) {
    super();
    this.mx = mx;

    const deviceId = mx.getDeviceId();
    if (!deviceId) throw new Error('Failed to initialize CallWidgetDriver! Device ID not found.');

    this.allowedCapabilities = getCallCapabilities(inRoomId, mx.getSafeUserId(), deviceId);
  }

  public async validateCapabilities(requested: Set<Capability>): Promise<Set<Capability>> {
    const allow = Array.from(requested).filter((cap) => this.allowedCapabilities.has(cap));
    return new Set(allow);
  }

  public async sendEvent(
    eventType: string,
    content: IContent,
    stateKey: string | null = null,
    targetRoomId: string | null = null
  ): Promise<ISendEventDetails> {
    const client = this.mx;
    const roomId = targetRoomId || this.inRoomId;

    if (!client || !roomId) throw new Error('Not in a room or not attached to a client');

    let r: { event_id: string } | null;
    if (typeof stateKey === 'string') {
      r = await client.sendStateEvent(
        roomId,
        eventType as keyof StateEvents,
        content as StateEvents[keyof StateEvents],
        stateKey
      );
    } else if (eventType === EventType.RoomRedaction) {
      // special case: extract the `redacts` property and call redact
      r = await client.redactEvent(roomId, content.redacts);
    } else {
      r = await client.sendEvent(
        roomId,
        eventType as keyof TimelineEvents,
        content as TimelineEvents[keyof TimelineEvents]
      );
    }

    if (isJoinMembership(eventType, content)) this.onMembershipSent?.();
    return { roomId, eventId: r.event_id };
  }

  /**
   * @experimental Part of MSC4354 (sticky events)
   */
  public async sendStickyEvent(
    stickyDurationMs: number,
    eventType: string,
    content: unknown,
    targetRoomId: string | null = null
  ): Promise<ISendEventDetails> {
    const client = this.mx;
    const roomId = targetRoomId || this.inRoomId;

    if (!client || !roomId) throw new Error('Not in a room or not attached to a client');

    // Throws UnsupportedStickyEventsEndpointError (not a MatrixError) when the homeserver
    // lacks MSC4354; the widget sees that as unsupported. EC only sends sticky events in its
    // matrix_2_0 mode, where it then shows StickyEventsRequiredError instead of falling back;
    // the default compatibility mode uses state events.
    const r = await client._unstable_sendStickyEvent(
      roomId,
      stickyDurationMs,
      null,
      eventType as keyof TimelineEvents,
      content as TimelineEvents[keyof TimelineEvents] & { msc4354_sticky_key: string }
    );

    if (isJoinMembership(eventType, content)) this.onMembershipSent?.();
    return { roomId, eventId: r.event_id };
  }

  public async sendDelayedEvent(
    delay: number,
    eventType: string,
    content: unknown,
    stateKey: string | null = null,
    targetRoomId: string | null = null
  ): Promise<ISendDelayedEventDetails> {
    const client = this.mx;
    const roomId = targetRoomId || this.inRoomId;

    if (!client || !roomId) throw new Error('Not in a room or not attached to a client');

    const delayOpts = { delay };

    let r: SendDelayedEventResponse | null;
    if (stateKey !== null) {
      // state event
      r = await client._unstable_sendDelayedStateEvent(
        roomId,
        delayOpts,
        eventType as keyof StateEvents,
        content as StateEvents[keyof StateEvents],
        stateKey
      );
    } else {
      // message event
      r = await client._unstable_sendDelayedEvent(
        roomId,
        delayOpts,
        null,
        eventType as keyof TimelineEvents,
        content as TimelineEvents[keyof TimelineEvents]
      );
    }

    return {
      roomId,
      delayId: r.delay_id,
    };
  }

  /**
   * @experimental Part of MSC4140, MSC4157 and MSC4354
   */
  public async sendDelayedStickyEvent(
    delay: number,
    stickyDurationMs: number,
    eventType: string,
    content: unknown,
    targetRoomId: string | null = null
  ): Promise<ISendDelayedEventDetails> {
    const client = this.mx;
    const roomId = targetRoomId || this.inRoomId;

    if (!client || !roomId) throw new Error('Not in a room or not attached to a client');

    const r = await client._unstable_sendStickyDelayedEvent(
      roomId,
      stickyDurationMs,
      { delay },
      null,
      eventType as keyof TimelineEvents,
      content as TimelineEvents[keyof TimelineEvents] & { msc4354_sticky_key: string }
    );

    return { roomId, delayId: r.delay_id };
  }

  public async cancelScheduledDelayedEvent(delayId: string): Promise<void> {
    const client = this.mx;

    if (!client) throw new Error('Not in a room or not attached to a client');

    await client._unstable_cancelScheduledDelayedEvent(delayId);
  }

  public async restartScheduledDelayedEvent(delayId: string): Promise<void> {
    const client = this.mx;

    if (!client) throw new Error('Not in a room or not attached to a client');

    await client._unstable_restartScheduledDelayedEvent(delayId);
  }

  public async sendScheduledDelayedEvent(delayId: string): Promise<void> {
    const client = this.mx;

    if (!client) throw new Error('Not in a room or not attached to a client');

    await client._unstable_sendScheduledDelayedEvent(delayId);
  }

  public async sendToDevice(
    eventType: string,
    encrypted: boolean,
    contentMap: { [userId: string]: { [deviceId: string]: object } }
  ): Promise<void> {
    const client = this.mx;

    if (encrypted) {
      const crypto = client.getCrypto();
      if (!crypto) throw new Error('E2EE not enabled');

      // attempt to re-batch these up into a single request
      const invertedContentMap: { [content: string]: { userId: string; deviceId: string }[] } = {};

      // eslint-disable-next-line no-restricted-syntax
      for (const userId of Object.keys(contentMap)) {
        const userContentMap = contentMap[userId];
        // eslint-disable-next-line no-restricted-syntax
        for (const deviceId of Object.keys(userContentMap)) {
          const content = userContentMap[deviceId];
          const stringifiedContent = JSON.stringify(content);
          invertedContentMap[stringifiedContent] = invertedContentMap[stringifiedContent] || [];
          invertedContentMap[stringifiedContent].push({ userId, deviceId });
        }
      }

      await Promise.all(
        Object.entries(invertedContentMap).map(async ([stringifiedContent, recipients]) => {
          const batch = await crypto.encryptToDeviceMessages(
            eventType,
            recipients,
            JSON.parse(stringifiedContent)
          );

          await client.queueToDevice(batch);
        })
      );
    } else {
      await client.queueToDevice({
        eventType,
        batch: Object.entries(contentMap).flatMap(([userId, userContentMap]) =>
          Object.entries(userContentMap).map(([deviceId, content]) => ({
            userId,
            deviceId,
            payload: content,
          }))
        ),
      });
    }
  }

  public async readRoomTimeline(
    roomId: string,
    eventType: string,
    msgtype: string | undefined,
    stateKey: string | undefined,
    limit: number,
    since: string | undefined
  ): Promise<IRoomEvent[]> {
    const safeLimit =
      limit > 0 ? Math.min(limit, Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER; // relatively arbitrary

    const room = this.mx.getRoom(roomId);
    if (room === null) return [];
    const results: MatrixEvent[] = [];
    const events = room.getLiveTimeline().getEvents();

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (results.length >= safeLimit) break;
      if (since !== undefined && ev.getId() === since) break;

      if (
        ev.getType() === eventType &&
        !ev.isState() &&
        (eventType !== EventType.RoomMessage || !msgtype || msgtype === ev.getContent().msgtype) &&
        (ev.getStateKey() === undefined || stateKey === undefined || ev.getStateKey() === stateKey)
      ) {
        results.push(ev);
      }
    }

    return results.map((e) => e.getEffectiveEvent() as IRoomEvent);
  }

  public async askOpenID(observer: SimpleObservable<IOpenIDUpdate>): Promise<void> {
    return observer.update({
      state: OpenIDRequestState.Allowed,
      token: await this.mx.getOpenIdToken(),
    });
  }

  public async readStickyEvents(roomId: string): Promise<IRoomEvent[]> {
    const room = this.mx.getRoom(roomId);
    if (room === null) return [];
    // Capability filtering is done by ClientWidgetApi before these reach the widget.
    return Array.from(room._unstable_getStickyEvents(), (e) => e.getEffectiveEvent() as IRoomEvent);
  }

  public async readRoomState(
    roomId: string,
    eventType: string,
    stateKey: string | undefined
  ): Promise<IRoomEvent[]> {
    const room = this.mx.getRoom(roomId);
    if (room === null) return [];
    const state = room.getLiveTimeline().getState(Direction.Forward);
    if (state === undefined) return [];

    if (stateKey === undefined)
      return state.getStateEvents(eventType).map((e) => e.getEffectiveEvent() as IRoomEvent);
    const event = state.getStateEvents(eventType, stateKey);
    return event === null ? [] : [event.getEffectiveEvent() as IRoomEvent];
  }

  public async readEventRelations(
    eventId: string,
    roomId?: string,
    relationType?: string,
    eventType?: string,
    from?: string,
    to?: string,
    limit?: number,
    direction?: 'f' | 'b'
  ): Promise<IReadEventRelationsResult> {
    const client = this.mx;
    const dir = direction as Direction;
    const targetRoomId = roomId ?? this.inRoomId ?? undefined;

    if (typeof targetRoomId !== 'string') {
      throw new Error('Error while reading the current room');
    }

    const { events, nextBatch, prevBatch } = await client.relations(
      targetRoomId,
      eventId,
      relationType ?? null,
      eventType ?? null,
      { from, to, limit, dir }
    );

    return {
      chunk: events.map((e) => e.getEffectiveEvent() as IRoomEvent),
      nextBatch: nextBatch ?? undefined,
      prevBatch: prevBatch ?? undefined,
    };
  }

  public async searchUserDirectory(
    searchTerm: string,
    limit?: number
  ): Promise<ISearchUserDirectoryResult> {
    const client = this.mx;

    const { limited, results } = await client.searchUserDirectory({ term: searchTerm, limit });

    return {
      limited,
      results: results.map((r) => ({
        userId: r.user_id,
        displayName: r.display_name,
        avatarUrl: r.avatar_url,
      })),
    };
  }

  public async getMediaConfig(): Promise<IGetMediaConfigResult> {
    const client = this.mx;

    return client.getMediaConfig();
  }

  public async getRtcTransports(): Promise<IRtcTransportsResult> {
    // Read at request time: the app's auto-discovery may still have been loading at call start.
    let wellKnownTransports = getWellKnownRtcTransports(this.getWellKnown?.());
    if (wellKnownTransports.length === 0) {
      wellKnownTransports = getWellKnownRtcTransports(
        this.mx.getClientWellKnown() as Record<string, unknown> | undefined
      );
    }
    const rtcTransports = await resolveRtcTransports(
      () => getHomeserverRtcTransports(this.mx),
      wellKnownTransports
    );

    return { rtc_transports: rtcTransports };
  }

  public async uploadFile(file: XMLHttpRequestBodyInit): Promise<{ contentUri: string }> {
    const client = this.mx;

    const uploadResult = await client.uploadContent(file);

    return { contentUri: uploadResult.content_uri };
  }

  // EC 0.26 uses MSC4039 downloads only for member avatars (HostBridge.downloadMedia).
  public async downloadFile(contentUri: string): Promise<{ file: XMLHttpRequestBodyInit }> {
    const httpUrl = mxcUrlToHttp(
      this.mx,
      contentUri,
      true,
      AVATAR_THUMBNAIL_SIZE,
      AVATAR_THUMBNAIL_SIZE,
      'scale'
    );
    if (!httpUrl) {
      throw new Error('Call widget failed to download file! No http url!');
    }
    const blob = await fetchAvatarThumbnail(httpUrl, this.mx.getAccessToken());
    return { file: toSafeAvatarBlob(blob) };
  }

  public getKnownRooms(): string[] {
    return this.mx.getVisibleRooms().map((r) => r.roomId);
  }

  // eslint-disable-next-line class-methods-use-this
  public processError(error: unknown): IWidgetApiErrorResponseDataDetails | undefined {
    return error instanceof MatrixError
      ? { matrix_api_error: error.asWidgetApiErrorData() }
      : undefined;
  }
}
