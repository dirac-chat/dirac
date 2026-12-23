import type { RoomSummary, SpaceNode } from '../../../backend/protocol.gen';
import type { KeyedStore } from '../../../backend/replica';
import { ListingPage, SpaceListings, sameFields, sameList } from './spaceListings';
import {
  SpaceGroup,
  SpaceLink,
  SpaceListing,
  SpaceTree,
  spaceGroups,
  spaceLinks,
} from './spaceTree';

const sameLink = (a: SpaceLink | undefined, b: SpaceLink | undefined): boolean =>
  a === b || (!!a && !!b && sameList(a.via, b.via) && sameFields({ ...a, via: b.via }, b));

const keepGroup = (last: SpaceGroup | undefined, next: SpaceGroup): SpaceGroup => {
  if (!last) return next;
  const before = new Map(last.rooms?.map((link) => [link.roomId, link]));
  const rooms = next.rooms?.map((link) => {
    const old = before.get(link.roomId);
    return old && sameLink(old, link) ? old : link;
  });
  const sameRooms =
    last.rooms && rooms ? sameList(last.rooms, rooms) : last.rooms === undefined && !rooms;
  if (sameRooms && sameLink(last.link, next.link)) return last;
  return { ...next, rooms: sameRooms ? last.rooms : rooms };
};

const keepGroups = (last: SpaceGroup[], next: SpaceGroup[]): SpaceGroup[] => {
  const before = new Map(last.map((group) => [group.spaceId, group]));
  const groups = next.map((group) => keepGroup(before.get(group.spaceId), group));
  return sameList(last, groups) ? last : groups;
};

/** One open page: the tree below its space, the same object while nothing in it changes. */
export class SpaceTreeView implements ListingPage {
  private nodes: readonly SpaceNode[] | undefined;

  private memberships: readonly RoomSummary[] | undefined;

  private known: ReadonlySet<string> | undefined;

  private revision = -1;

  private links: ReadonlyMap<string, readonly SpaceLink[]> = new Map();

  private tree: SpaceTree;

  private readonly listings: SpaceListings;

  private readonly spaces: KeyedStore<SpaceNode>;

  private readonly rooms: KeyedStore<RoomSummary>;

  private readonly spaceId: string;

  constructor(
    listings: SpaceListings,
    spaces: KeyedStore<SpaceNode>,
    rooms: KeyedStore<RoomSummary>,
    spaceId: string
  ) {
    this.listings = listings;
    this.spaces = spaces;
    this.rooms = rooms;
    this.spaceId = spaceId;
    this.tree = {
      groups: [],
      listings: new Map(),
      retry: () => listings.retry(this.joined().keys()),
    };
  }

  /** For `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    const stops = [
      this.spaces.subscribe(() => {
        this.listings.look();
        listener();
      }),
      this.rooms.subscribe(() => {
        this.listings.look();
        listener();
      }),
      this.listings.open(this, listener),
    ];
    return () => stops.forEach((stop) => stop());
  };

  get = (): SpaceTree => {
    const nodes = this.spaces.all();
    const { known, revision } = this.listings;
    const memberships = this.rooms.all();
    if (nodes === this.nodes && memberships === this.memberships && revision === this.revision) {
      return this.tree;
    }

    let { groups, listings } = this.tree;
    if (nodes !== this.nodes || known !== this.known) {
      const spaces = new Map(nodes.map((node) => [node.roomId, node]));
      groups = keepGroups(groups, spaceGroups(this.spaceId, spaces, known));
      const links = new Map<string, readonly SpaceLink[]>();
      groups.forEach(({ spaceId }) => {
        const node = spaces.get(spaceId);
        if (node) links.set(spaceId, spaceLinks(node));
      });
      this.links = links;
    }
    const next = new Map<string, SpaceListing>();
    this.links.forEach((links, spaceId) => next.set(spaceId, this.listing(spaceId, links)));
    if (!sameList([...listings.keys(), ...listings.values()], [...next.keys(), ...next.values()])) {
      listings = next;
    }
    this.nodes = nodes;
    this.memberships = memberships;
    this.known = known;
    this.revision = revision;
    if (groups !== this.tree.groups || listings !== this.tree.listings) {
      this.tree = { ...this.tree, groups, listings };
    }
    return this.tree;
  };

  /** A space's listing with the rooms still waited for, the last one if it says the same. */
  private listing(spaceId: string, links: readonly SpaceLink[]): SpaceListing {
    const listing = this.listings.of(spaceId, links);
    const pending = this.notJoined(this.listings.unanswered(spaceId, links));
    if (pending.length === 0) return listing;
    const last = this.tree.listings.get(spaceId);
    const same = last?.pending && sameList([...last.pending], pending);
    const next = { ...listing, pending: same ? last.pending : new Set(pending) };
    return last && sameFields(last, next) ? last : next;
  }

  joined(): ReadonlyMap<string, readonly SpaceLink[]> {
    this.get();
    return this.links;
  }

  notJoined(links: readonly SpaceLink[]): string[] {
    if (this.rooms.status === 'loading') return [];
    return links
      .filter(({ roomId }) => this.rooms.get(roomId)?.membership !== 'joined')
      .map(({ roomId }) => roomId);
  }
}
