import { Place, SUGGESTED, placeId } from './place';

export type Network = { instance: string; name: string };

export type Tab = {
  id: string;
  place: Place;
  name: string;
  own?: true;
  /** Whether the user can take it away: one they added, or only came to. */
  removable?: true;
};

type TabsOf = {
  own: string;
  /** The servers the app's configuration names. */
  configured: readonly string[];
  /** The servers the user added. */
  added: readonly string[];
  /** The servers an address or a profile led to since the app started. */
  visited: readonly string[];
  networks: readonly Network[];
  /** The name of the suggestions' tab, when there is one. */
  suggested?: string;
  /** What is open: it has a tab in any case. */
  open?: Place;
};

/** The tabs in their order. No place twice: the first one counts. */
export const tabsOf = ({
  own,
  configured,
  added,
  visited,
  networks,
  suggested,
  open,
}: TabsOf): Tab[] => {
  const tabs = new Map<string, Tab>();
  const add = (place: Place, name: string, more?: Pick<Tab, 'own' | 'removable'>) => {
    const id = placeId(place);
    if (!tabs.has(id)) tabs.set(id, { id, place, name, ...more });
  };
  add({ server: own }, own, { own: true });
  configured.forEach((server) => add({ server: server.toLowerCase() }, server.toLowerCase()));
  [...added, ...visited].forEach((server) => add({ server }, server, { removable: true }));
  if (open && !open.suggested && open.instance === undefined) {
    add({ server: open.server }, open.server, { removable: true });
  }
  networks.forEach(({ instance, name }) => add({ server: own, instance }, name));
  if (open && !open.suggested && open.instance !== undefined) add(open, open.instance);
  if (suggested !== undefined) add(SUGGESTED, suggested);
  return [...tabs.values()];
};

/** The networks a homeserver's bridges reach, from its answer of any shape. */
export const networksIn = (answer: unknown): Network[] => {
  if (typeof answer !== 'object' || answer === null) return [];
  return Object.values(answer).flatMap((protocol): Network[] => {
    const instances: unknown = protocol?.instances;
    if (!Array.isArray(instances)) return [];
    return instances.flatMap((one): Network[] => {
      const instance: unknown = one?.instance_id;
      if (typeof instance !== 'string' || !instance) return [];
      const name: unknown = one.desc;
      return [{ instance, name: typeof name === 'string' && name.trim() ? name : instance }];
    });
  });
};
