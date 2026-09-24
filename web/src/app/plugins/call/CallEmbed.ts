import {
  ClientEvent,
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  type ReceivedToDeviceMessage,
  Room,
  RoomStateEvent,
} from 'matrix-js-sdk';
import {
  ClientWidgetApi,
  IRoomEvent,
  IWidget,
  Widget,
  WidgetApiToWidgetAction,
  WidgetApiFromWidgetAction,
  WidgetDriver,
  IWidgetApiRequest,
  IWidgetApiRequestEmptyData,
  IWidgetApiErrorResponseData,
  IWidgetApiResponseData,
  IStickyActionRequest,
} from 'matrix-widget-api';
import { CallWidgetDriver } from './CallWidgetDriver';
import { trimTrailingSlash } from '../../utils/common';
import {
  ElementCallIntent,
  ElementCallThemeKind,
  ElementMediaStateDetail,
  ElementWidgetActions,
} from './types';
import { CallControl } from './CallControl';
import { CallControlState } from './CallControlState';
import { CallErrorReason, CallTeardown } from './CallTeardown';

export class CallEmbed {
  private mx: MatrixClient;

  public readonly call: ClientWidgetApi;

  public readonly iframe: HTMLIFrameElement;

  public readonly room: Room;

  public joined = false;

  public readonly control: CallControl;

  private readonly container: HTMLElement;

  private readUpToMap: { [roomId: string]: string } = {}; // room ID to event ID

  private eventsToFeed = new WeakSet<MatrixEvent>();

  private readonly disposables: Array<() => void> = [];

  private disposed = false;

  private readonly teardownListeners = new Set<() => void>();

  private readonly teardown = new CallTeardown(
    () => {
      this.teardownListeners.forEach((listener) => listener());
    },
    () => this.onErrorChange()
  );

  private footerObserver: MutationObserver | undefined;

  // Between a hangup and teardown EC is still leaving the MatrixRTC session.
  private leavingState = false;

  // EC has sent its MatrixRTC membership, so it got past authenticating with the SFU.
  private connectedState = false;

  // Heading of EC's error page, if it shows one.
  private errorTitleText: string | undefined;

  private readonly stateListeners = new Set<() => void>();

  // Bound once so the exact same references are passed to mx.on/mx.off;
  // `.bind(this)` at each call site creates a fresh function and the listeners
  // would never be removed.
  private readonly boundOnEvent = this.onEvent.bind(this);

  private readonly boundOnEventDecrypted = this.onEventDecrypted.bind(this);

  private readonly boundOnStateUpdate = this.onStateUpdate.bind(this);

  private readonly boundOnToDeviceMessage = this.onToDeviceMessage.bind(this);

  /**
   * EC 0.26 turns the camera on by default once it has found one, unless the intent is a
   * voice one, and has no URL parameter for the initial mute state. So a call that should
   * start with the camera off uses the voice intents.
   */
  static getIntent(dm: boolean, ongoing: boolean, video: boolean): ElementCallIntent {
    if (ongoing) {
      if (dm) {
        return video ? ElementCallIntent.JoinExistingDM : ElementCallIntent.JoinExistingDMVoice;
      }
      return video ? ElementCallIntent.JoinExisting : ElementCallIntent.JoinExistingVoice;
    }

    if (dm) return video ? ElementCallIntent.StartCallDM : ElementCallIntent.StartCallDMVoice;
    return video ? ElementCallIntent.StartCall : ElementCallIntent.StartCallVoice;
  }

  static getWidget(
    mx: MatrixClient,
    room: Room,
    intent: ElementCallIntent,
    themeKind: ElementCallThemeKind
  ): Widget {
    const userId = mx.getSafeUserId();
    const deviceId = mx.getDeviceId() ?? '';
    const clientOrigin = window.location.origin;
    const widgetId = 'call-embed';

    const params = new URLSearchParams({
      widgetId,
      parentUrl: clientOrigin,
      baseUrl: mx.baseUrl,
      roomId: room.roomId,
      userId,
      deviceId,
      intent,

      skipLobby: 'true',
      confineToRoom: 'true',
      perParticipantE2EE: room.hasEncryptionStateEvent().toString(),
      lang: 'en-EN',
      theme: themeKind,
      // EC >= 0.22 draws a gradient by default; the host view already provides the background.
      background: 'solid',
    });

    const widgetUrl = new URL(
      `${trimTrailingSlash(import.meta.env.BASE_URL)}/public/element-call/index.html`,
      window.location.origin
    );
    widgetUrl.search = params.toString();

    const options: IWidget = {
      id: widgetId,
      creatorUserId: userId,
      name: 'Call',
      type: 'm.call',
      url: widgetUrl.href,
      waitForIframeLoad: false,
      data: {},
    };

    const widget: Widget = new Widget(options);

    return widget;
  }

  static getIframe(url: string): HTMLIFrameElement {
    const iframe = document.createElement('iframe');

    iframe.title = 'Call Embed';
    iframe.sandbox =
      'allow-forms allow-scripts allow-same-origin allow-popups allow-modals allow-downloads';
    iframe.allow = 'microphone; camera; display-capture; autoplay; clipboard-write;';
    iframe.src = url;

    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = 'none';

    return iframe;
  }

  constructor(
    mx: MatrixClient,
    room: Room,
    widget: Widget,
    container: HTMLElement,
    initialControlState?: CallControlState,
    getWellKnown?: () => Record<string, unknown> | undefined
  ) {
    const iframe = CallEmbed.getIframe(
      widget.getCompleteUrl({ currentUserId: mx.getSafeUserId() })
    );
    container.append(iframe);

    const callWidgetDriver: WidgetDriver = new CallWidgetDriver(mx, room.roomId, getWellKnown, () =>
      this.onConnected()
    );
    const call: ClientWidgetApi = new ClientWidgetApi(widget, iframe, callWidgetDriver);

    this.mx = mx;
    this.call = call;
    this.room = room;
    this.iframe = iframe;
    this.container = container;

    const controlState = initialControlState ?? new CallControlState(true, false, true);
    this.control = new CallControl(controlState, call, iframe);

    let initialMediaEvent = true;
    this.disposables.push(
      this.listenAction<ElementMediaStateDetail>(ElementWidgetActions.DeviceMute, (evt) => {
        if (initialMediaEvent) {
          initialMediaEvent = false;
          this.control.applyState();
          return;
        }
        this.control.onMediaState(evt);
      })
    );

    this.start();
  }

  get roomId(): string {
    return this.room.roomId;
  }

  get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  public setTheme(theme: ElementCallThemeKind) {
    return this.call.transport.send(WidgetApiToWidgetAction.ThemeChange, {
      name: theme,
    });
  }

  public async hangup() {
    // A failed EC may be dead: don't wait for it.
    if (this.error) {
      this.teardown.onClose();
      return;
    }
    // EC answers by leaving and asking to be closed; tear down anyway if it never does.
    this.setLeaving(true);
    this.teardown.onHangupRequested();
    await this.call.transport.send(ElementWidgetActions.HangupCall, {});
  }

  public get leaving(): boolean {
    return this.leavingState;
  }

  public get connected(): boolean {
    return this.connectedState;
  }

  /** Set when EC failed, or never connected; its own error page then needs to be shown. */
  public get error(): CallErrorReason | undefined {
    return this.teardown.error;
  }

  public get errorTitle(): string | undefined {
    return this.error ? this.errorTitleText : undefined;
  }

  /** Called when `leaving`, `connected` or `error` changes. */
  public onStateChange(callback: () => void): () => void {
    this.stateListeners.add(callback);
    return () => {
      this.stateListeners.delete(callback);
    };
  }

  private emitStateChange(): void {
    this.stateListeners.forEach((listener) => listener());
  }

  private setLeaving(leaving: boolean): void {
    if (this.leavingState === leaving) return;
    this.leavingState = leaving;
    this.emitStateChange();
  }

  private onConnected(): void {
    this.teardown.onConnected();
    if (this.connectedState) return;
    this.connectedState = true;
    this.emitStateChange();
  }

  private onErrorChange(): void {
    if (this.error) {
      this.leavingState = false;
      // EC's error page (ErrorView) titles the error with its only `h1`.
      try {
        this.errorTitleText = this.document?.querySelector('h1')?.textContent?.trim() || undefined;
      } catch {
        this.errorTitleText = undefined;
      }
    }
    this.emitStateChange();
  }

  /**
   * Called once Element Call is done and the embed should be disposed of: after it asks to
   * be closed, or a while after a hangup if it never does.
   */
  public onTeardown(callback: () => void): () => void {
    this.teardownListeners.add(callback);
    return () => {
      this.teardownListeners.delete(callback);
    };
  }

  public onPreparing(callback: () => void) {
    return this.listenEvent('preparing', callback);
  }

  public onPreparingError(callback: (error: any) => void) {
    return this.listenEvent('error:preparing', callback);
  }

  public onReady(callback: () => void) {
    return this.listenEvent('ready', callback);
  }

  public onCapabilitiesNotified(callback: () => void) {
    return this.listenEvent('capabilitiesNotified', callback);
  }

  private start() {
    this.teardown.start();
    // Room widgets get locked to the room they were added in
    this.call.setViewedRoomId(this.roomId);
    this.disposables.push(
      this.listenAction(ElementWidgetActions.JoinCall, this.onCallJoined.bind(this))
    );
    // EC posts the hangup before it has left the MatrixRTC session, so disposing here would
    // drop its leave; it asks to be closed once that is done (not after an error though).
    this.disposables.push(
      this.listenAction(ElementWidgetActions.HangupCall, this.onCallHangup.bind(this))
    );
    this.disposables.push(
      this.listenAction(ElementWidgetActions.Close, () => this.teardown.onClose())
    );
    this.disposables.push(
      this.listenAction<IStickyActionRequest>(
        WidgetApiFromWidgetAction.UpdateAlwaysOnScreen,
        async (evt) => {
          // EC gives this up when leaving (then asks to be closed) or on an error (then not).
          if (evt.detail.data?.value === false) this.teardown.onAlwaysOnScreenOff();
          return { success: true };
        }
      )
    );

    // Populate the map of "read up to" events for this widget with the current event in every room.
    // This is a bit inefficient, but should be okay. We do this for all rooms in case the widget
    // requests timeline capabilities in other rooms down the road. It's just easier to manage here.
    this.mx.getRooms().forEach((room) => {
      // Timelines are most recent last
      const events = room.getLiveTimeline()?.getEvents() || [];
      const roomEvent = events[events.length - 1];
      if (!roomEvent) return; // force later code to think the room is fresh
      this.readUpToMap[room.roomId] = roomEvent.getId()!;
    });

    // Attach listeners for feeding events - the underlying widget classes handle permissions for us
    this.mx.on(ClientEvent.Event, this.boundOnEvent);
    this.mx.on(MatrixEventEvent.Decrypted, this.boundOnEventDecrypted);
    this.mx.on(RoomStateEvent.Events, this.boundOnStateUpdate);
    this.mx.on(ClientEvent.ReceivedToDeviceMessage, this.boundOnToDeviceMessage);
  }

  /**
   * Stops the widget messaging for if it is started. Skips stopping if it is an active
   * widget.
   * @param opts
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardown.dispose();
    this.footerObserver?.disconnect();
    this.footerObserver = undefined;
    this.disposables.forEach((disposable) => {
      disposable();
    });
    this.call.stop();
    this.container.removeChild(this.iframe);
    this.control.dispose();

    this.mx.off(ClientEvent.Event, this.boundOnEvent);
    this.mx.off(MatrixEventEvent.Decrypted, this.boundOnEventDecrypted);
    this.mx.off(RoomStateEvent.Events, this.boundOnStateUpdate);
    this.mx.off(ClientEvent.ReceivedToDeviceMessage, this.boundOnToDeviceMessage);

    // Clear internal state
    this.readUpToMap = {};
    this.eventsToFeed = new WeakSet<MatrixEvent>();
  }

  private onCallJoined(): void {
    this.joined = true;
    this.teardown.onJoin();
    this.setLeaving(false);
    // EC 0.26 announces the join before it renders its footer.
    this.whenFooterRendered(() => {
      this.applyStyles();
      this.control.startObserving();
    });
  }

  private onCallHangup(): void {
    this.joined = false;
    this.setLeaving(true);
    this.teardown.onHangup();
  }

  private whenFooterRendered(callback: () => void): void {
    this.footerObserver?.disconnect();
    this.footerObserver = undefined;

    const doc = this.document;
    if (!doc?.body) return;
    const rendered = () => doc.querySelector('[data-testid="incall_leave"]') !== null;
    if (rendered()) {
      callback();
      return;
    }

    const observer = new MutationObserver(() => {
      if (!rendered()) return;
      observer.disconnect();
      this.footerObserver = undefined;
      callback();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
    this.footerObserver = observer;
  }

  private applyStyles(): void {
    const doc = this.document;
    if (!doc) return;

    doc.body.style.setProperty('background', 'none', 'important');
    const controls = doc.body.querySelector('[data-testid="incall_leave"]')?.parentElement
      ?.parentElement;
    if (controls) {
      controls.style.setProperty('position', 'absolute');
      controls.style.setProperty('visibility', 'hidden');
    }
  }

  private onEvent(ev: MatrixEvent): void {
    if (this.disposed) return;
    this.mx.decryptEventIfNeeded(ev);
    this.feedEvent(ev);
  }

  private onEventDecrypted(ev: MatrixEvent): void {
    if (this.disposed) return;
    this.feedEvent(ev);
  }

  private onStateUpdate(ev: MatrixEvent): void {
    if (this.disposed || this.call === null) return;
    const raw = ev.getEffectiveEvent();
    this.call.feedStateUpdate(raw as IRoomEvent).catch((e) => {
      console.error('Error sending state update to widget: ', e);
    });
  }

  private async onToDeviceMessage({
    message,
    encryptionInfo,
  }: ReceivedToDeviceMessage): Promise<void> {
    if (this.disposed) return;
    // Messages arrive already decrypted; encryptionInfo is set only for encrypted ones.
    await this.call?.feedToDevice(message, encryptionInfo !== null);
  }

  /**
   * Determines whether the event has a relation to an unknown parent.
   */
  private relatesToUnknown(ev: MatrixEvent): boolean {
    // Replies to unknown events don't count
    if (!ev.relationEventId || ev.replyEventId) return false;
    const room = this.mx.getRoom(ev.getRoomId());
    return room === null || !room.findEventById(ev.relationEventId);
  }

  /**
   * Advances the "read up to" marker for a room to a certain event. No-ops if
   * the event is before the marker.
   * @returns Whether the "read up to" marker was advanced.
   */
  private advanceReadUpToMarker(ev: MatrixEvent): boolean {
    const evId = ev.getId();
    if (evId === undefined) return false;
    const roomId = ev.getRoomId();
    if (roomId === undefined) return false;
    const room = this.mx.getRoom(roomId);
    if (room === null) return false;

    const upToEventId = this.readUpToMap[ev.getRoomId()!];
    if (!upToEventId) {
      // There's no marker yet; start it at this event
      this.readUpToMap[roomId] = evId;
      return true;
    }

    // Small optimization for exact match (skip the search)
    if (upToEventId === evId) return false;

    // Timelines are most recent last, so reverse the order and limit ourselves to 100 events
    // to avoid overusing the CPU.
    const timeline = room.getLiveTimeline();
    const events = [...timeline.getEvents()].reverse().slice(0, 100);
    function isRelevantTimelineEvent(timelineEvent: MatrixEvent): boolean {
      return timelineEvent.getId() === upToEventId || timelineEvent.getId() === ev.getId();
    }
    const possibleMarkerEv = events.find(isRelevantTimelineEvent);
    if (possibleMarkerEv?.getId() === upToEventId) {
      // The event must be somewhere before the "read up to" marker
      return false;
    }
    if (possibleMarkerEv?.getId() === ev.getId()) {
      // The event is after the marker; advance it
      this.readUpToMap[roomId] = evId;
      return true;
    }

    // We can't say for sure whether the widget has seen the event; let's
    // just assume that it has
    return false;
  }

  /**
   * Determines whether the event comes from a room that we've been invited to
   * (in which case we likely don't have the full timeline).
   */
  private isFromInvite(ev: MatrixEvent): boolean {
    const room = this.mx.getRoom(ev.getRoomId());
    return room?.getMyMembership() === KnownMembership.Invite;
  }

  private feedEvent(ev: MatrixEvent): void {
    if (this.disposed || this.call === null) return;
    if (
      // If we had decided earlier to feed this event to the widget, but
      // it just wasn't ready, give it another try
      this.eventsToFeed.delete(ev) ||
      // Skip marker timeline check for events with relations to unknown parent because these
      // events are not added to the timeline here and will be ignored otherwise:
      // https://github.com/matrix-org/matrix-js-sdk/blob/d3dfcd924201d71b434af3d77343b5229b6ed75e/src/models/room.ts#L2207-L2213
      this.relatesToUnknown(ev) ||
      // Skip marker timeline check for rooms where membership is
      // 'invite', otherwise the membership event from the invitation room
      // will advance the marker and new state events will not be
      // forwarded to the widget.
      this.isFromInvite(ev) ||
      // Check whether this event would be before or after our "read up to" marker. If it's
      // before, or we can't decide, then we assume the widget will have already seen the event.
      // If the event is after, or we don't have a marker for the room,
      // then the marker will advance and we'll send it through.
      // This approach of "read up to" prevents widgets receiving decryption spam from startup or
      // receiving ancient events from backfill and such.
      this.advanceReadUpToMarker(ev)
    ) {
      // If the event is still being decrypted, remember that we want to
      // feed it to the widget (even if not strictly in the order given by
      // the timeline) and get back to it later
      if (ev.isBeingDecrypted() || ev.isDecryptionFailure()) {
        this.eventsToFeed.add(ev);
      } else {
        const raw = ev.getEffectiveEvent();
        this.call.feedEvent(raw as IRoomEvent).catch((e) => {
          console.error('Error sending event to widget: ', e);
        });
      }
    }
  }

  public listenAction<T>(
    type: string,
    callback: (event: CustomEvent<T>) => void | Promise<void | IWidgetApiResponseData>
  ) {
    const handler = (event: CustomEvent<T>) => {
      event.preventDefault();
      Promise.resolve(callback(event))
        .then((response) => {
          const payload =
            (response ?? ({} as IWidgetApiRequestEmptyData)) as IWidgetApiResponseData;
          this.call.transport.reply(event.detail as IWidgetApiRequest, payload);
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.call.transport.reply(
            event.detail as IWidgetApiRequest,
            {
              error: {
                message,
              },
            } as IWidgetApiErrorResponseData
          );
        });
    };

    this.call.on(`action:${type}`, handler as (...args: any[]) => void);
    return () => {
      this.call.off(`action:${type}`, handler as (...args: any[]) => void);
    };
  }

  public listenEvent<T>(type: string, callback: (event: T) => void) {
    this.call.on(type, callback);
    return () => {
      this.call.off(type, callback);
    };
  }
}
