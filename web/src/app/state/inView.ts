import type { AccountSummary } from '../../backend/protocol.gen';
import type { KeyedStore, Replica } from '../../backend/replica';

type Streams = Pick<Replica, 'store' | 'retain' | 'release'>;
type Accounts = Pick<KeyedStore<AccountSummary>, 'all' | 'subscribe'>;
type Page = Pick<Document, 'visibilityState' | 'addEventListener'> & {
  defaultView?: Pick<Window, 'addEventListener'> | null;
};

/**
 * Tells every running account for as long as this window can be seen, by a
 * stream that is open then: how often it asks whether its homeserver is
 * back, while that is away, goes by it, and it asks at once when a window
 * comes into view. A window that closes or reloads is told of too, as hidden:
 * the backend keeps then what the next start shows first. An account that has not started yet is left to start when
 * its turn comes.
 */
export const tellInView = (replica: Streams, accounts: Accounts, page: Page): void => {
  /** What closes each stream, by the sign-in it is open for. */
  const open = new Map<string, () => void>();
  let gone = false;
  const look = () => {
    const seen = gone || page.visibilityState === 'hidden' ? [] : accounts.all();
    const wanted = new Map(
      seen
        .filter(({ phase }) => phase === 'ready')
        .map((summary) => [`${summary.account}\n${summary.signIn ?? ''}`, summary])
    );
    Array.from(open).forEach(([key, close]) => {
      if (wanted.has(key)) return;
      open.delete(key);
      close();
    });
    wanted.forEach(({ account, signIn }, key) => {
      if (open.has(key)) return;
      const store = replica.store('inView', {}, account, signIn);
      replica.retain(store);
      open.set(key, () => replica.release(store, 0));
    });
  };
  accounts.subscribe(look);
  page.addEventListener('visibilitychange', look);
  page.defaultView?.addEventListener('pagehide', () => {
    gone = true;
    look();
  });
  // Shown again from the browser's own memory of it.
  page.defaultView?.addEventListener('pageshow', () => {
    gone = false;
    look();
  });
  look();
};
