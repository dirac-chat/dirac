import {
  EXPLORE_SERVER_PREFIX,
  KEYWORD_PREFIX,
  SETTINGS,
  type AccountSettings,
  type JsonValue,
  type SettingsOffered,
  type SettingsOf,
  type SettingsPart,
} from '../../src/backend/protocol.gen';
import { sameValue } from '../../src/app/state/preferences/same';
import type { MockBackend } from './mockBackend';

const PARTS: SettingsPart[] = ['you', 'youPrivate', 'account', 'accountPrivate'];
const OF_ACCOUNT: SettingsPart[] = ['account', 'accountPrivate'];

const partOfKey = (key: string): SettingsPart => {
  if (key.startsWith(EXPLORE_SERVER_PREFIX)) return 'youPrivate';
  if (key.startsWith(KEYWORD_PREFIX)) return 'accountPrivate';
  return SETTINGS[key as keyof typeof SETTINGS].part;
};

type Said = Partial<Omit<SettingsOf, 'values' | 'kept'>>;
type Account = { values: Record<string, JsonValue>; said: Record<SettingsPart, Said> };

/** The settings that each account's homeserver holds, as its backend tells them. */
export class KeptSettings {
  private readonly accounts = new Map<string, Account>();

  constructor(private readonly backend: MockBackend, ids: string[]) {
    ids.forEach((id) => {
      this.accounts.set(id, {
        values: {},
        said: { you: {}, youPrivate: {}, account: {}, accountPrivate: {} },
      });
      backend.value('settings', {}, this.says(id), id);
    });
    backend.handle('settings.set', ({ changes }, id = '') => {
      const of = this.of(id);
      changes.forEach(({ key, value }) => {
        if (value === null) delete of.values[key];
        else of.values[key] = value;
      });
      this.tell(id);
      return null;
    });
    backend.handle('settings.offer', ({ part, values }, id = ''): SettingsOffered => {
      const of = this.of(id);
      const theirs = Object.keys(of.values).filter((key) => partOfKey(key) === part);
      const chosen = values.filter((one) => one.chosen);
      if (theirs.length === 0) {
        chosen.forEach(({ key, value }) => {
          of.values[key] = value;
        });
        this.tell(id);
        return { outcome: 'given', differs: [] };
      }
      const differs = values
        .filter(({ key, value, chosen: mine }) =>
          key in of.values ? !sameValue(of.values[key], value) : mine
        )
        .map(({ key }) => key);
      const differ = chosen.length > 0 && differs.length > 0;
      return { outcome: differ ? 'differs' : 'joined', differs: differ ? differs : [] };
    });
    backend.handle('settings.choose', ({ part, choice }, id = '') => {
      const said = this.of(id).said[part];
      if (choice === 'noted') delete said.note;
      else if (choice === 'overwrite') delete said.locked;
      else if (OF_ACCOUNT.includes(part)) said.state = choice;
      if (choice === 'together') said.differs = [];
      this.tell(id);
      return null;
    });
  }

  /** What another device of the account wrote, by the names of the settings. */
  write(id: string, values: Record<string, JsonValue>) {
    Object.assign(this.of(id).values, values);
    this.tell(id);
  }

  /** What the backend says of one part, besides its values. */
  say(id: string, part: SettingsPart, said: Said) {
    Object.assign(this.of(id).said[part], said);
    this.tell(id);
  }

  values(id: string): Record<string, JsonValue> {
    return { ...this.of(id).values };
  }

  private of(id: string): Account {
    const found = this.accounts.get(id);
    if (!found) throw new Error(`no account ${id}`);
    return found;
  }

  private tell(id: string) {
    this.backend.fixture('settings', {}, id)?.set(this.says(id));
  }

  private says(id: string): AccountSettings {
    const { values, said } = this.of(id);
    const items = (prefix: string) =>
      Object.keys(values)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    const [you, youPrivate, account, accountPrivate] = PARTS.map((part): SettingsOf => {
      const own = Object.entries(values).filter(([key]) => partOfKey(key) === part);
      return {
        values: Object.fromEntries(own.filter(([key]) => key in SETTINGS)),
        kept: own.length > 0 ? 'something' : 'nothing',
        settled: true,
        state: 'together',
        differs: [],
        careful: false,
        waiting: false,
        ...said[part],
      };
    });
    return {
      you,
      youPrivate,
      account,
      accountPrivate,
      keywords: items(KEYWORD_PREFIX),
      exploreServers: items(EXPLORE_SERVER_PREFIX),
    };
  }
}

/** Has the backend answer for the settings of these accounts, which have none yet. */
export const keepSettings = (backend: MockBackend, ids: string[]): KeptSettings =>
  new KeptSettings(backend, ids);
