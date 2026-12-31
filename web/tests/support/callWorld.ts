// Calls in the invented world of the main view: a homeserver with or without a
// call server, a voice room, who is in which room's call, rings, and the side
// of a call the backend has. The screen of a call is `fixtures/call-screen.html`,
// put in Element Call's place by `callView.mjs`. A suite changes it all from
// outside through `window.calls`.

/* eslint-disable max-classes-per-file */
import type { CallMember, CallUpdate, IncomingCall } from '../../src/backend/protocol.gen';
import { ValueFixture, backendError } from './mockBackend';
import type { MockBackend } from './mockBackend';
import type { World } from './world';

export const VOICE_ROOM = '!deck:example.org';

type Refusal = { code: 'conflict' | 'bad_request' | 'network' | 'internal'; message: string };

type Message = {
  api: string;
  action?: string;
  widgetId?: string;
  data?: { content?: object };
};

/** The backend's side of the calls: every subscription is a call of its own. */
class CallStream extends ValueFixture<'call'> {
  /** Told of every call the page starts; says why it is refused, if it is. */
  private readonly asked: () => Refusal | undefined;

  private calls = 0;

  constructor(backend: MockBackend, asked: () => Refusal | undefined) {
    super(backend, { t: 'started', callId: 'call-0' });
    this.asked = asked;
  }

  begin(sub: Parameters<ValueFixture<'call'>['begin']>[0]) {
    const refusal = this.asked();
    if (refusal) {
      this.subs.add(sub);
      this.end(refusal);
      return;
    }
    this.calls += 1;
    this.set({ t: 'started', callId: `call-${this.calls}` });
    super.begin(sub);
  }
}

export class CallWorld {
  /** The room of every call the page started, with the ring it answers. */
  readonly starts: {
    account?: string;
    roomId: string;
    answering?: string;
    launch?: string;
  }[] = [];

  /** The memberships written: true for one that joins, false for one that leaves. */
  readonly memberships: boolean[] = [];

  private readonly world: World;

  private readonly streams = new Set<CallStream>();

  private refusal: Refusal | undefined;

  private declineError: string | undefined;

  private holding = false;

  private readonly held: (() => void)[] = [];

  private livekit: boolean | 'unreachable';

  /** `calls` is what the page's address says of calls; null when it says nothing. */
  constructor(world: World, calls: string | null) {
    this.world = world;
    this.livekit = calls === 'unreachable' ? 'unreachable' : calls === '';
    const { backend } = world;
    backend.onStream('call', ({ roomId, answering, launch }) => {
      const stream = new CallStream(backend, () => {
        this.starts.push({ roomId, answering: answering?.notification, launch });
        return this.refusal;
      });
      this.streams.add(stream);
      return stream;
    });
    backend.handle('call.fromWidget', async ({ message }) => {
      this.fromScreen(JSON.parse(message) as Message);
      return null;
    });
    backend.handle('call.transports', async () => {
      if (this.livekit === 'unreachable') throw backendError('network', 'Not reachable');
      return { transports: [], livekit: this.livekit };
    });
    backend.handle('call.decline', async ({ notification }, account) => {
      if (this.declineError) throw backendError('network', this.declineError);
      const others = this.rings(account).filter((ring) => ring.notification !== notification);
      this.setRings(others, account);
      return null;
    });
    backend.handle('notifications.canDeliver', async () => ({}));
    if (calls !== null) {
      world.addRoom({
        roomId: VOICE_ROOM,
        name: 'Voice Deck',
        roomType: 'org.matrix.msc3417.call',
      });
    }
  }

  private fromScreen(request: Message) {
    if (request.api !== 'fromWidget') return;
    if (request.action === 'content_loaded') {
      this.tell({
        api: 'toWidget',
        widgetId: request.widgetId,
        requestId: 'driver-1',
        action: 'notify_capabilities',
        data: {},
      });
    }
    const answer = () => this.tell({ ...request, response: {} });
    if (request.action === 'send_event') {
      const joins = Object.keys(request.data?.content ?? {}).length > 0;
      this.memberships.push(joins);
      // Whoever is in the room's call has answered its ring.
      const { roomId } = this.starts[this.starts.length - 1];
      const others = this.rings().filter((ring) => ring.roomId !== roomId);
      if (joins && others.length < this.rings().length) this.setRings(others);
      if (this.holding) {
        this.held.push(answer);
        return;
      }
    }
    answer();
  }

  private tell(message: object) {
    const update: CallUpdate = { t: 'toWidget', message: JSON.stringify(message) };
    this.streams.forEach((stream) => {
      if (stream.open > 0) stream.set(update);
    });
  }

  private rings(account?: string): IncomingCall[] {
    return this.world.backend.fixture('incomingCalls', {}, account)?.get() ?? [];
  }

  private setRings(rings: IncomingCall[], account?: string) {
    this.world.backend.fixture('incomingCalls', {}, account)?.set(rings);
  }

  /** Whether the homeserver has a call server, or cannot be asked. */
  server(livekit: boolean | 'unreachable') {
    this.livekit = livekit;
  }

  /**
   * Who is in a room's call, a device each: `@ada:example.org`,
   * `@ada:example.org|PHONE`, or `@ada:example.org|PHONE|voice` for one that
   * joined a voice call; `mine` when this very device is, from another window.
   */
  inCall(roomId: string, devices: string[], mine = false) {
    const members: CallMember[] = devices.map((device) => {
      const [userId, deviceId = 'LAPTOP', kind] = device.split('|');
      return { userId, deviceId, audioOnly: kind === 'voice' };
    });
    const call = {
      participants: Array.from(new Set(members.map(({ userId }) => userId))),
      devices: members.length,
      mine,
      members,
    };
    this.world.change(roomId, {
      hasActiveCall: members.length > 0,
      call: members.length > 0 ? call : undefined,
    });
  }

  /**
   * Someone rings the account on the screen, or another `account` of this
   * device, in a direct chat; the same `id` is the same ring.
   */
  ring(
    roomId: string,
    sender: string,
    fields: Partial<IncomingCall> & { id?: string } = {},
    account?: string
  ) {
    const { id = 'ring-1', ...rest } = fields;
    const notification = `$${id}`;
    const ring = {
      roomId,
      sender,
      senderName: this.world.nameIn(roomId, sender),
      senderAvatarUrl: this.world.pictureIn(roomId, sender),
      callerDevice: 'PHONE',
      generation: 1,
      notification,
      expiresTs: Date.now() + 60_000,
      ...rest,
    };
    const others = this.rings(account).filter((one) => one.notification !== notification);
    this.setRings([...others, ring], account);
  }

  /** Whether an account takes its time to open: its session is not told yet. */
  slowToOpen(account: string, slow: boolean) {
    const session = this.world.backend.fixture('session', {}, account);
    const told = session?.get();
    if (told) session?.set({ ...told, homeserver: slow ? '' : 'https://example.org' });
  }

  /** Whether the page has a room's list of members open. */
  listsMembers(roomId: string, account?: string): boolean {
    const list = this.world.backend.fixture('members', { roomId }, account);
    return list !== undefined && list.open > 0;
  }

  /** The backend tells of a message that notifies. */
  tells(roomId: string, eventId: string, sender: string, body: string, account?: string) {
    this.world.backend.fixture('notifications', {}, account)?.set({
      roomId,
      eventId,
      sender,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body },
      sound: false,
      highlight: true,
      ts: Date.now(),
      text: body,
    });
  }

  /** Nobody rings any more: answered on another device, or given up. */
  ringsEnd(account?: string) {
    this.setRings([], account);
  }

  /** The rings are told again as they are, as after a lost message. */
  ringsAgain() {
    this.setRings(this.rings().map((ring) => ({ ...ring })));
  }

  /** Declining fails with this message, until called without one. */
  refuseDecline(message?: string) {
    this.declineError = message;
  }

  /** The backend refuses every call from now on, until called without a code. */
  refuse(code?: Refusal['code'], message = 'No') {
    this.refusal = code && { code, message };
  }

  /** The homeserver takes its time over a call's membership, until `release`. */
  hold() {
    this.holding = true;
  }

  release() {
    this.holding = false;
    this.held.splice(0).forEach((answer) => answer());
  }

  /** The backend's side of the running call goes away. */
  end(code: Refusal['code'] = 'network', message = 'The connection is gone') {
    this.streams.forEach((stream) => stream.end({ code, message }));
  }

  /** What the app shows that is told again after a loss: rooms, people, rings, the session. */
  private shown() {
    const { backend } = this.world;
    const rooms = backend.fixture('rooms', {});
    return [
      rooms,
      backend.fixture('accounts', {}, null),
      backend.fixture('session', {}),
      backend.fixture('spaces', {}),
      backend.fixture('incomingCalls', {}),
      ...(rooms?.all() ?? []).flatMap(({ roomId }) => [
        backend.fixture('room', { roomId }),
        backend.fixture('members', { roomId }),
      ]),
    ];
  }

  /** The app loses what it was told, and asks for all of it anew. */
  lose() {
    this.shown().forEach((fixture) => fixture?.gap());
  }

  /** It is told everything again. */
  tellAgain() {
    this.shown().forEach((fixture) => fixture?.resume());
  }

  /** The connection to the homeserver goes, or comes back. */
  connection(sync: 'running' | 'offline') {
    const { backend } = this.world;
    const session = backend.fixture('session', {});
    if (session) session.set({ ...session.get(), sync });
    const accounts = backend.fixture('accounts', {}, null);
    accounts?.upsert(...accounts.all().map((one) => ({ ...one, sync })));
  }

  /** How many calls the backend runs now. */
  running(): number {
    return Array.from(this.streams).filter(({ open }) => open > 0).length;
  }
}

declare global {
  interface Window {
    /** How the next calls go, and the stand-in's own way in: `fixtures/call-screen.html`. */
    callPlan?: Record<string, unknown>;
    /** Where the call was seen besides its place, for `calls-kept`. */
    callPlaces?: string[];
    callScreen: unknown;
    /** What `callView.mjs` writes down of the rings on this page. */
    tones: { sounding: number; started: number };
    notified: { title: string; body?: string; onclick?: () => void }[];
    /** The Android app around a call, as `calls-phone` plays it. */
    phoneShell: {
      held: boolean;
      told: ({ id: string; muted: boolean } | { ended: string })[];
      given: { kind: string; live: boolean }[];
      ask: (what: 'mute' | 'unmute' | 'end' | 'hold' | 'resume') => void;
      phoneCall: (held: boolean) => void;
    };
    /** The same around one of Dirac's own calls: `ownCallShell.mjs`. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ownShell: any;
  }
}

/** What a suite does to the calls through `window.calls`. */
export type CallControl = Pick<
  CallWorld,
  | 'server'
  | 'inCall'
  | 'ring'
  | 'tells'
  | 'ringsEnd'
  | 'ringsAgain'
  | 'refuseDecline'
  | 'refuse'
  | 'hold'
  | 'listsMembers'
  | 'slowToOpen'
  | 'release'
  | 'end'
  | 'lose'
  | 'tellAgain'
  | 'connection'
  | 'running'
> & {
  starts: () => CallWorld['starts'];
  memberships: () => boolean[];
};

export const callControlOf = (calls: CallWorld): CallControl => ({
  server: calls.server.bind(calls),
  inCall: calls.inCall.bind(calls),
  ring: calls.ring.bind(calls),
  tells: calls.tells.bind(calls),
  ringsEnd: calls.ringsEnd.bind(calls),
  ringsAgain: calls.ringsAgain.bind(calls),
  refuseDecline: calls.refuseDecline.bind(calls),
  refuse: calls.refuse.bind(calls),
  hold: calls.hold.bind(calls),
  listsMembers: calls.listsMembers.bind(calls),
  slowToOpen: calls.slowToOpen.bind(calls),
  release: calls.release.bind(calls),
  end: calls.end.bind(calls),
  lose: calls.lose.bind(calls),
  tellAgain: calls.tellAgain.bind(calls),
  connection: calls.connection.bind(calls),
  running: calls.running.bind(calls),
  starts: () => calls.starts.map((start) => ({ ...start })),
  memberships: () => [...calls.memberships],
});
