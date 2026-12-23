// Rooms and spaces in numbers, for the suites of the rail and the room lists.

export const ROBIN = '@robin:example.org';
export const GUILD = '!guild:example.org';
export const CRAFTS = '!crafts:example.org';
export const LOOMS = '!looms:example.org';
export const KILNS = '!kilns:example.org';

const UNREAD = '(, \\d+ (unread message|mention|invite)s?)*$';

/** A button of the rail by its name, whatever it says of what is unread. */
export const railTile = (view, name) => {
  const exactly = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return view.page
    .getByTestId('rail-scroll')
    .getByRole('button', { name: new RegExp(`^${exactly}${UNREAD}`) });
};

/** What the name of a tile says of what is unread; null for nothing. */
export const unreadOn = async (locator) =>
  (await locator.first().getAttribute('aria-label')).match(new RegExp(UNREAD))[0].slice(2) || null;

/** The name of a tile without that. */
export const withoutUnread = (label) => label?.replace(new RegExp(UNREAD), '');

/** The page of a space, for a suite's `at`. */
export const inSpace = (spaceId, page = 'lobby') => `/${encodeURIComponent(spaceId)}/${page}/`;

/** The ID of a room by its name: "Quay 07" is `!quay07:example.org`. */
export const idOf = (name) => `!${name.toLowerCase().replaceAll(' ', '')}:example.org`;

/** As many names as asked for: "Quay 00", "Quay 01" and so on. */
export const numbered = (name, count) =>
  Array.from({ length: count }, (_, index) => `${name} ${String(index).padStart(2, '0')}`);

export const roomsNamed = (names, fields = {}) =>
  names.map((name) => ({ roomId: idOf(name), name, ...fields }));

/** A space and what is in it, in this order. */
export const spaceOf = (roomId, children) => ({
  roomId,
  children: children.map((child, index) => ({
    roomId: child,
    via: ['example.org'],
    order: String(index).padStart(5, '0'),
    suggested: false,
    ts: 0,
  })),
});

/** The account's push rules with these rooms muted. */
export const mutedRules = (roomIds) => ({
  global: {
    override: roomIds.map((roomId) => ({
      rule_id: roomId,
      default: false,
      enabled: true,
      actions: [],
      conditions: [{ kind: 'event_match', key: 'room_id', pattern: roomId }],
    })),
  },
});

/** Three accounts on one device; the first is the one every world has. */
export const OFFICE = '@robin:example.net';
export const CLUB = '@club:example.net';
export const threeAccounts = [
  [
    'addAccount',
    {
      account: OFFICE,
      displayName: 'Robin at Work',
      rooms: [
        { roomId: '!floor:example.net', name: 'Second Floor', isSpace: true },
        { roomId: '!wing:example.net', name: 'West Wing', isSpace: true },
        { roomId: '!plans:example.net', name: 'Floor Plans' },
        { roomId: '!lunch:example.net', name: 'Lunch' },
      ],
      spaces: [
        spaceOf('!floor:example.net', ['!plans:example.net']),
        spaceOf('!wing:example.net', ['!plans:example.net']),
      ],
    },
  ],
  [
    'addAccount',
    {
      account: CLUB,
      displayName: 'Rowing Club',
      rooms: [{ roomId: '!boats:example.net', name: 'Boats' }],
    },
  ],
];
