// The homeservers behind the sign-in pages, played on the mock backend: what
// each offers, who has an account there, the steps it asks for before it
// makes one, and what it says when it refuses. Who signs in is in the small
// world of the main view (`world.ts`) afterwards.

import type {
  AccountSummary,
  BackendError as BackendErrorData,
  Capability,
  JsonValue,
  LoggedIn,
  QrLoginSupport,
  RegisterFlows,
  RegistrationStatus,
  ResumeLogin,
  RetiredSignIn,
  ServerInfo,
  SsoProvider,
  UiaAnswer,
  UiaAsk,
  UiaError,
} from '../../src/backend/protocol.gen';
import type { CommandName } from '../../src/backend/client';
import { CommandHandler, Deferred, MockBackend, backendError, deferred } from './mockBackend';
import { ME, World } from './world';

/** What a homeserver offers, and how it answers. */
export type Homeserver = {
  /** Its address, `https://matrix.` and its name by default. */
  baseUrl?: string;
  password?: boolean;
  /** The providers of single sign-on; none named is the homeserver's own. */
  sso?: SsoProvider[];
  qrLogin?: QrLoginSupport;
  slidingSync?: boolean;
  registration?: RegistrationStatus;
  /** What it asks for before it makes an account. */
  flows?: string[][];
  params?: { [stage in string]: JsonValue };
  retryAfterMs?: number;
  /** It makes accounts without signing in to them. */
  withoutSession?: boolean;
  /** Stages whose own page the user went through. */
  donePages?: string[];
  /** The link it mailed was followed. */
  linkFollowed?: boolean;
  /** What it says instead of mailing a link. */
  mailRefused?: string;
  /** It mails no other link for now, and says how long: 0 leaves that out. */
  mailLimitedMs?: number;
};

export type SignInStart = {
  servers?: { [name in string]: Homeserver };
  /** Who is signed in as the page opens. */
  signedIn?: string[];
  /** Whose session has ended, and how. */
  ended?: { [account in string]: AccountSummary['attention'] };
  /** The servers the app offers, the first by default. */
  list?: string[];
  /** Whether another may be typed; it may by default. */
  others?: boolean;
  capabilities?: Capability[];
};

/** An error as a homeserver gives it. */
export type Refusal = BackendErrorData & { once?: boolean };

type Person = { userId: string; name: string; email: string; password: string; gone?: boolean };

const PASSWORD = 'correct horse';
const PEOPLE: Person[] = [
  { userId: ME, name: 'Robin Vale', email: 'robin@example.org', password: PASSWORD },
  {
    userId: '@wren:example.org',
    name: 'Wren Vale',
    email: 'wren@example.org',
    password: PASSWORD,
  },
  {
    userId: '@gone:example.org',
    name: 'Gone',
    email: 'gone@example.org',
    password: PASSWORD,
    gone: true,
  },
];

/** Where the sign-ins of this browser are kept, as the backend keeps them. */
const KEPT = 'mock.signedIn';
const TOKEN_OF = 'token-';
/** Tokens the homeserver is not reached with, and why. */
const UNREACHED: Partial<Record<string, BackendErrorData['code']>> = {
  'token-untrusted': 'certificate',
  'token-unencrypted': 'insecure',
};
const REGISTRATION_TOKEN = 'seedling';

const matrixError = (errcode: string, status: number, message: string, retryAfterMs?: number) =>
  backendError('matrix', message, { errcode, status, retryAfterMs });

/** Why a homeserver does not mail its link to an address; nothing where it does. */
const mailRefusal = (
  { mailRefused, mailLimitedMs }: Homeserver,
  address: string
): UiaError | undefined => {
  if (!address.includes('@')) {
    return { errcode: 'M_INVALID_EMAIL', message: 'Not an email address' };
  }
  if (mailRefused) return { errcode: 'M_THREEPID_DENIED', message: mailRefused };
  if (mailLimitedMs === undefined) return undefined;
  return {
    errcode: 'M_LIMIT_EXCEEDED',
    message: 'Too Many Requests',
    ...(mailLimitedMs > 0 && { retryAfterMs: mailLimitedMs }),
  };
};

/** A homeserver's name, however it was typed. */
const bareName = (typed: string) => typed.replace(/^https?:\/\//, '').replace(/^matrix\./, '');

type Kept = { account: string; slot: string; replaced?: string[] };

const readKept = (): Kept[] | undefined => {
  try {
    const kept = window.localStorage.getItem(KEPT);
    return kept === null ? undefined : JSON.parse(kept);
  } catch {
    return undefined;
  }
};

/** Runs one step of the homeserver's questions after another until a flow is through. */
type Questions = {
  server: string;
  flows: string[][];
  params: { [stage in string]: JsonValue };
  request: number;
  password?: string;
};

export class SignInWorld {
  readonly world = new World();

  readonly backend: MockBackend = this.world.backend;

  readonly servers: { [name in string]: Homeserver };

  private readonly held = new Map<string, Deferred<void>>();

  private readonly refused = new Map<string, Refusal>();

  /** The sign-in each blank login was begun to replace. */
  private readonly resumes = new Map<string, ResumeLogin>();

  /** The sign-ins removed from this device that the page has yet to forget. */
  private readonly retired: RetiredSignIn[] = [];

  private readonly people = PEOPLE.map((one) => ({ ...one }));

  /** Whom `signOnAs` named. */
  private other: Person | undefined = this.people[0];

  private next = 2;

  constructor(start: SignInStart) {
    this.servers = start.servers ?? { 'example.org': {} };
    const kept = readKept();
    const signedIn: Kept[] =
      kept ??
      (start.signedIn ?? []).map((account, index) => ({ account, slot: `slot-${index + 1}` }));
    this.accounts.reset(
      signedIn.map(({ account, slot, replaced }, index) => ({
        ...this.summaryOf(account, slot),
        replacedSignIns: replaced,
        order: index,
        ...(start.ended?.[account] && kept === undefined
          ? { attention: start.ended[account], phase: 'failed', sync: 'idle' }
          : {}),
      }))
    );
    this.next = signedIn.length + 2;
    this.backend.app.lastActive = signedIn[0]?.account;
    this.commands();
  }

  private get accounts() {
    return this.backend.fixture('accounts', {}, null)!;
  }

  private keep() {
    const signedIn = this.accounts
      .all()
      .filter(({ phase }) => phase !== 'pending')
      .map(({ account, slot, replacedSignIns }) => ({ account, slot, replaced: replacedSignIns }));
    try {
      window.localStorage.setItem(KEPT, JSON.stringify(signedIn));
    } catch {
      // A browser that stores nothing.
    }
  }

  /** What the list says of an account that is signed in, whose client can then open. */
  private summaryOf(userId: string, slot: string): AccountSummary {
    const person = this.people.find((one) => one.userId === userId);
    const session = this.backend.fixture('session', {})!.get();
    const deviceId = userId === ME ? session.deviceId : `DEVICE${slot}`;
    if (userId !== ME) {
      this.backend.value('session', {}, { ...session, userId, deviceId }, userId);
      this.backend.mirror(userId);
    }
    return {
      account: userId,
      slot,
      signIn: `sign-in ${slot}`,
      phase: 'ready',
      userId,
      deviceId,
      homeserver: this.servers[userId.split(':')[1]]?.baseUrl ?? session.homeserver,
      displayName: person?.name ?? userId,
      order: this.accounts.all().length,
      sync: 'running',
      unread: { notifications: 0, mentions: 0 },
    };
  }

  // --- What a suite changes ---------------------------------------------------

  /** Changes what a homeserver offers, or adds one. */
  offer(name: string, changes: Homeserver) {
    this.servers[name] = { ...this.servers[name], ...changes };
  }

  /** Has a command wait, or only those for one homeserver (`auth.discover example.org`). */
  hold(what: string) {
    this.held.set(what, deferred<void>());
  }

  release(what: string) {
    this.held.get(what)?.resolve();
    this.held.delete(what);
  }

  /** Has a command fail, or only those for one homeserver. */
  refuse(what: string, refusal: Refusal) {
    this.refused.set(what, refusal);
  }

  allow(what: string) {
    this.refused.delete(what);
  }

  /** The accounts on this device, by their keys. */
  listed(): string[] {
    return this.accounts.all().map(({ account }) => account);
  }

  /** The session of an account ends, on another device for example. */
  end(account: string, attention: AccountSummary['attention']) {
    const summary = this.accounts.get(account);
    if (summary) this.accounts.upsert({ ...summary, attention, phase: 'failed', sync: 'idle' });
  }

  /** The slot of an account is being cleaned up, as after a sign-in given up in another tab. */
  clean(account: string) {
    const summary = this.accounts.get(account);
    const cleaning = { removing: true, running: true, deleted: false };
    if (summary) this.accounts.upsert({ ...summary, cleaning });
  }

  /** Who signs in where the page is not told: by a QR code, or in the system's browser. */
  signOnAs(userId: string) {
    this.other = this.people.find((one) => one.userId === userId);
  }

  /** What the device that signs this one in with a QR code has come to. */
  qr(account: string, value: JsonValue) {
    this.backend.fixture('auth.qr', {}, account)?.set(value);
  }

  // --- What the backend answers -----------------------------------------------

  private async letThrough(method: string, server: string | undefined) {
    const keys = [method, `${method} ${server}`];
    for (const key of keys) {
      await this.held.get(key)?.promise;
    }
    const key = keys.find((one) => this.refused.has(one));
    if (key === undefined) return;
    const { once, code, message, matrix } = this.refused.get(key)!;
    if (once) this.refused.delete(key);
    throw backendError(code, message, matrix);
  }

  private on<M extends CommandName>(method: M, handler: CommandHandler<M>) {
    this.backend.handle(method, async (params, account, id) => {
      const { server } = (params ?? {}) as { server?: string };
      await this.letThrough(method, server);
      return handler(params, account, id);
    });
  }

  private serverOf(name: string): Homeserver {
    const server = this.servers[bareName(name)];
    if (!server) throw backendError('not_found', `No homeserver ${name}`);
    return server;
  }

  private signIn(person: Person | undefined, pending: string | undefined): LoggedIn {
    if (!person) throw matrixError('M_FORBIDDEN', 403, 'Invalid username or password');
    if (person.gone) {
      throw matrixError('M_USER_DEACTIVATED', 403, 'This account has been deactivated');
    }
    const blank = pending === undefined ? undefined : this.accounts.get(pending);
    // Removed meanwhile: what the homeserver made is signed out again.
    if (!blank) throw backendError('cancelled', 'The account is being removed');
    if (blank.phase !== 'pending') throw backendError('bad_request', 'No blank login');
    const { userId } = person;
    const here = this.accounts.get(userId);
    const resume = this.resumes.get(blank.account);
    const deviceId = `DEVICE${blank.slot}`;
    if (here && resume?.slot === here.slot) {
      return { account: userId, deviceId, switched: false, sessionLeft: false, recovery: resume };
    }
    if (here) {
      return { account: userId, deviceId: here.deviceId!, switched: true, sessionLeft: false };
    }
    if (resume) throw backendError('conflict', 'That is another account.');
    const summary = this.summaryOf(userId, blank.slot);
    const started = () => {
      // Removed before it started: it does not start any more.
      if (!this.accounts.get(blank.account)) return;
      this.accounts.remove(blank.account);
      this.accounts.upsert(summary);
      this.keep();
    };
    // The list may name it only a while after the sign-in was answered.
    const waits = this.held.get('started');
    if (waits) waits.promise.then(started);
    else started();
    return { account: userId, deviceId: summary.deviceId!, switched: false, sessionLeft: false };
  }

  /** The answer to a sign-in, whose account may be listed before it is there. */
  private async answered(signedIn: LoggedIn): Promise<LoggedIn> {
    await this.held.get('answered')?.promise;
    return signedIn;
  }

  private async questions({ server, flows, params, request, password }: Questions) {
    const completed: string[] = [];
    let error: UiaError | undefined;
    let emailSentTo: string | undefined;
    const isDone = () => flows.some((flow) => flow.every((stage) => completed.includes(stage)));
    const ownPages = ['m.login.recaptcha', 'm.login.sso', 'm.login.msisdn', 'm.login.terms'];
    while (!isDone()) {
      const ask: UiaAsk = {
        flows,
        completed: [...completed],
        params,
        fallback: Object.fromEntries(
          ownPages.map((stage) => [
            stage,
            `https://matrix.${server}/_matrix/client/v3/auth/${stage}/fallback/web?session=s1`,
          ])
        ),
        session: 's1',
        ...(error && { error }),
        ...(emailSentTo !== undefined && { emailSentTo }),
      };
      const answer: UiaAnswer | null = await this.backend.ask(request, 'uia', ask);
      if (answer === null) throw backendError('cancelled', 'Given up');
      await this.letThrough('answer', server);
      error = undefined;
      const refused = (errcode: string, message: string) => {
        error = { errcode, message };
      };
      const now = this.servers[server];
      if (answer.stage === 'm.login.email.identity' && answer.sendTo !== undefined) {
        error = mailRefusal(now, answer.sendTo);
        if (!error) emailSentTo = answer.sendTo;
      } else if (answer.stage === 'm.login.email.identity') {
        if (now.linkFollowed) completed.push(answer.stage);
        else refused('M_UNAUTHORIZED', 'The link in the email was not opened yet');
      } else if (answer.stage === 'm.login.registration_token') {
        if (answer.token === REGISTRATION_TOKEN) completed.push(answer.stage);
        else refused('M_UNAUTHORIZED', 'Unknown registration token');
      } else if (answer.stage === 'm.login.password') {
        if (answer.password === password) completed.push(answer.stage);
        else refused('M_FORBIDDEN', 'Wrong password');
      } else if (answer.stage === 'fallback') {
        const left = flows[0].find((stage) => !completed.includes(stage))!;
        if (now.donePages?.includes(left)) completed.push(left);
        else refused('M_UNAUTHORIZED', 'That page is not through yet');
      } else completed.push(answer.stage);
    }
  }

  private commands() {
    const { backend } = this;
    this.on('accounts.beginLogin', ({ resume }) => {
      // Never one that a page before this one had.
      const slot = `slot-${performance.timeOrigin}-${this.next}`;
      this.next += 1;
      const account = `pending:${slot}`;
      if (resume) this.resumes.set(account, resume);
      this.accounts.upsert({
        account,
        slot,
        phase: 'pending',
        order: 0,
        sync: 'idle',
        unread: { notifications: 0, mentions: 0 },
      });
      return { account };
    });
    this.on('accounts.confirmRecovery', ({ pending }) => {
      const resume = this.resumes.get(pending)!;
      const ended = this.accounts.all().find(({ slot }) => slot === resume.slot)!;
      const { slot } = this.accounts.get(pending)!;
      this.accounts.remove(pending);
      const summary = {
        ...this.summaryOf(ended.account, slot),
        replacedSignIns: [...(ended.replacedSignIns ?? []), ended.signIn!],
        order: ended.order,
      };
      this.accounts.upsert(summary);
      this.keep();
      return summary.signIn!;
    });
    this.on('accounts.remove', ({ account }) => {
      // By its slot, whatever account is on it by now, or by its user.
      const gone = this.accounts
        .all()
        .find((one) => one.account === account || `pending:${one.slot}` === account);
      if (!gone) throw backendError('not_found', `No account ${account}`);
      if (gone.signIn !== undefined) {
        this.retired.push({ account: gone.account, signIn: gone.signIn });
      }
      this.accounts.remove(gone.account);
      this.keep();
      return { sessionEnded: true, neverReached: false };
    });
    this.on('app.state', () => {
      const listed = this.accounts.all().filter(({ phase }) => phase !== 'pending');
      return {
        sessionsLeft: [],
        retired: this.retired,
        listedUsers: listed.map(({ userId }) => userId!),
        listedSignIns: listed.map(({ signIn }) => signIn!),
      };
    });
    this.on('app.dismissRetired', () => {
      this.retired.length = 0;
      return null;
    });
    this.on('accounts.setActive', ({ account }) => {
      if (!this.accounts.get(account)) throw backendError('not_found', `No account ${account}`);
      return null;
    });
    this.on('auth.discover', ({ server }): ServerInfo => {
      const offered = this.serverOf(server);
      return {
        baseUrl: offered.baseUrl ?? `https://matrix.${bareName(server)}`,
        versions: ['v1.11'],
        slidingSync: offered.slidingSync ?? true,
        passwordLogin: offered.password ?? true,
        ...(offered.sso && { sso: { providers: offered.sso } }),
        // The codes come with it.
        oauth: offered.qrLogin !== undefined,
        ...(offered.qrLogin && { qrLogin: offered.qrLogin }),
      };
    });
    this.on('auth.loginPassword', ({ user, password }, account) =>
      this.signIn(
        this.people.find(
          (one) =>
            [one.userId, one.userId.slice(1).split(':')[0], one.email].includes(user) &&
            one.password === password
        ),
        account
      )
    );
    this.on('auth.loginToken', async ({ token }, account) => {
      const unreached = UNREACHED[token];
      if (unreached) throw backendError(unreached, '');
      return this.answered(
        this.signIn(
          this.people.find(
            ({ userId }) => userId === `@${token.slice(TOKEN_OF.length)}:example.org`
          ),
          account
        )
      );
    });
    this.on('auth.ssoUrl', ({ server, redirectUrl, idpId, action }) => {
      const url = new URL(`https://id.${server}/sign-on${idpId ? `/${idpId}` : ''}`);
      url.searchParams.set('redirectUrl', redirectUrl);
      if (action) url.searchParams.set('action', action);
      return { url: url.toString() };
    });
    this.on('auth.loginSso', (_, account) => this.signIn(this.other, account));
    const left = new Set<string>();
    this.on('auth.loginQr', ({ attempt }, account) => {
      if (left.has(attempt)) throw backendError('cancelled', 'The sign-in was canceled');
      return this.answered(this.signIn(this.other, account));
    });
    backend.onStream('auth.qr', (_, account) => {
      if (account === undefined) return undefined;
      return backend.value('auth.qr', {}, null, account);
    });
    this.on('auth.qrCancel', ({ attempt }) => {
      left.add(attempt);
      return null;
    });
    this.on('auth.qrCheckCode', () => null);
    this.on('auth.registerFlows', ({ server }): RegisterFlows => {
      const offered = this.serverOf(server);
      const { registration = 'open', retryAfterMs } = offered;
      const open = registration === 'open';
      return {
        status: registration,
        flows: open ? offered.flows ?? [['m.login.dummy']] : [],
        params: open ? offered.params ?? {} : {},
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      };
    });
    this.on('auth.register', async ({ server, username, password }, account, request) => {
      const { flows = [['m.login.dummy']], params = {}, withoutSession } = this.serverOf(server);
      const userId = `@${username}:${server}`;
      if (this.people.some((one) => one.userId === userId)) {
        throw matrixError('M_USER_IN_USE', 400, 'User ID already taken');
      }
      if (/[^a-z0-9._=/-]/.test(username)) {
        throw matrixError('M_INVALID_USERNAME', 400, 'User ID can only contain a-z');
      }
      if (password.length < 8) {
        throw matrixError('M_PASSWORD_TOO_SHORT', 400, 'Password must be 8 characters or more');
      }
      await this.questions({ server, flows, params, request });
      await this.letThrough('registered', server);
      const person = { userId, name: username, email: `${username}@${server}`, password };
      this.people.push(person);
      if (withoutSession) return { account: userId, signedIn: false, switched: false };
      const { deviceId, switched } = this.signIn(person, account);
      return { account: userId, signedIn: true, deviceId, switched };
    });
    this.on('auth.resetPassword', async ({ server, email, newPassword }, _, request) => {
      const person = this.people.find((one) => one.email === email);
      if (!person) {
        throw matrixError('M_THREEPID_NOT_FOUND', 400, 'Email not found');
      }
      const flows = this.serverOf(server).flows ?? [['m.login.email.identity']];
      const from = { server, flows, params: {}, request, password: person.password };
      await this.sentLink(from, email);
      person.password = newPassword;
      return null;
    });
  }

  /** The questions of a password reset, which begin with the link on its way. */
  private async sentLink(from: Questions, email: string) {
    const completed: string[] = [];
    let error: UiaError | undefined;
    for (;;) {
      const answer: UiaAnswer | null = await this.backend.ask(from.request, 'uia', {
        flows: from.flows,
        completed: [...completed],
        params: {},
        fallback: {},
        session: 's1',
        emailSentTo: email,
        ...(error && { error }),
      });
      if (answer === null) throw backendError('cancelled', 'Given up');
      await this.letThrough('answer', from.server);
      error = undefined;
      if (answer.stage === 'm.login.password') {
        if (answer.password === from.password) completed.push(answer.stage);
        else error = { errcode: 'M_FORBIDDEN', message: 'Wrong password' };
      } else if (answer.stage === 'm.login.email.identity' && answer.sendTo !== undefined) {
        error = mailRefusal(this.servers[from.server], answer.sendTo);
      } else if (this.servers[from.server].linkFollowed) completed.push('m.login.email.identity');
      else
        error = { errcode: 'M_UNAUTHORIZED', message: 'The link in the email was not opened yet' };
      if (from.flows.some((flow) => flow.every((stage) => completed.includes(stage)))) return;
    }
  }
}

export type SignInControl = Pick<
  SignInWorld,
  'offer' | 'hold' | 'release' | 'refuse' | 'allow' | 'listed' | 'end' | 'clean' | 'signOnAs' | 'qr'
> & {
  /** What the pages asked the backend by a command, in order. */
  asked: (method: CommandName) => { params: JsonValue; account: string | undefined }[];
};

export const signInControlOf = (signIn: SignInWorld): SignInControl => ({
  offer: signIn.offer.bind(signIn),
  hold: signIn.hold.bind(signIn),
  release: signIn.release.bind(signIn),
  refuse: signIn.refuse.bind(signIn),
  allow: signIn.allow.bind(signIn),
  listed: signIn.listed.bind(signIn),
  end: signIn.end.bind(signIn),
  clean: signIn.clean.bind(signIn),
  signOnAs: signIn.signOnAs.bind(signIn),
  qr: signIn.qr.bind(signIn),
  asked: (method) =>
    JSON.parse(
      JSON.stringify(
        signIn.backend.calls
          .filter((call) => call.method === method)
          .map(({ params, account }) => ({ params, account }))
      )
    ),
});
