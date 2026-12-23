import type { ClientConfig } from '../../hooks/useClientConfig';
import { getExploreFeaturedPath, getExploreServerPath } from '../../pages/pathUtils';
import { getMxIdServer } from '../../utils/matrix';
import { RoomType } from '../../../types/matrix/room';

/** What a tab shows: the list of a server, of a network behind it, or the suggestions. */
export type Place =
  | { suggested: true }
  | { suggested?: undefined; server: string; instance?: string };

export type Kind = 'rooms' | 'spaces' | undefined;

/** What of a place is shown. */
export type Asked = { term: string; kind: Kind };

export const SUGGESTED: Place = { suggested: true };

/** One text for each place, the same for the same place. */
export const placeId = (place: Place): string => {
  if (place.suggested) return 'suggested';
  return place.instance === undefined ? place.server : `${place.server} ${place.instance}`;
};

export const ownServer = (account: string): string => (getMxIdServer(account) ?? '').toLowerCase();

// As the addresses of the page have always been written.
const ROOMS_TYPE = 'null';

export const askedIn = (search: URLSearchParams): Asked => {
  const type = search.get('type');
  let kind: Kind;
  if (type === RoomType.Space) kind = 'spaces';
  else if (type === ROOMS_TYPE) kind = 'rooms';
  return { term: (search.get('term') ?? '').trim(), kind };
};

/** The address of a place with a search and a kind. */
export const placePath = (place: Place, { term, kind }: Asked): string => {
  const search = new URLSearchParams();
  if (term) search.set('term', term);
  if (kind) search.set('type', kind === 'spaces' ? RoomType.Space : ROOMS_TYPE);
  if (!place.suggested && place.instance !== undefined) search.set('instance', place.instance);
  const path = place.suggested ? getExploreFeaturedPath() : getExploreServerPath(place.server);
  const query = search.toString();
  return query ? `${path}?${query}` : path;
};

/** Where Explore Rooms opens for an account: at its own server's rooms. */
export const exploreStartPath = (config: ClientConfig, account: string): string =>
  config.featuredCommunities?.openAsDefault
    ? getExploreFeaturedPath()
    : getExploreServerPath(ownServer(account));
