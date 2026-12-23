import type { AppBackend } from '../backend';
import { loggedInAccounts } from '../backend';
import { settings } from './store';

/**
 * Connects the settings to the accounts of this device: who is signed in,
 * what their backends say, and the way to ask them. Returns what ends it.
 */
export const linkSettings = ({
  client,
  replica,
  accounts,
}: Pick<AppBackend, 'client' | 'replica' | 'accounts'>): (() => void) => {
  const { layer } = settings;
  if (!layer) return () => undefined;

  const streams = new Map<string, () => void>();
  const listen = (account: string, signIn: string | undefined): (() => void) => {
    const stream = replica.store('settings', {}, account, signIn);
    const hear = () => {
      const said = stream.get();
      if (said) layer.heard(account, said);
    };
    replica.retain(stream);
    const stop = stream.subscribe(hear);
    hear();
    return () => {
      stop();
      replica.release(stream);
    };
  };

  let last = '';
  const look = () => {
    // While it is asked for again, what it said before stands.
    if (accounts.status === 'loading') return;
    const now = loggedInAccounts(accounts.all());
    const list = JSON.stringify(now.map(({ account, signIn }) => [account, signIn]));
    if (list === last) return;
    last = list;
    layer.accountsAre(now.map(({ account }) => account));
    const wanted = new Map(now.map((one) => [`${one.account}\n${one.signIn ?? ''}`, one]));
    streams.forEach((stop, key) => {
      if (wanted.has(key)) return;
      stop();
      streams.delete(key);
    });
    wanted.forEach(({ account, signIn }, key) => {
      if (!streams.has(key)) streams.set(key, listen(account, signIn));
    });
  };

  layer.connect({
    set: (account, params) => client.request('settings.set', params, account),
    offer: (account, params) => client.request('settings.offer', params, account),
    choose: (account, params) => client.request('settings.choose', params, account),
  });
  const stop = accounts.subscribe(look);
  look();
  return () => {
    stop();
    layer.connect(undefined);
    streams.forEach((end) => end());
  };
};
