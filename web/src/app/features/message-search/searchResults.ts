import type { SearchHit } from '../../../backend/protocol.gen';
import type { SearchEvent } from './searchIndex';
import type { SearchContext } from './useMessageSearch';

/** One message a search found. */
export type FoundMessage = {
  event: SearchEvent;
  /** How well it fits, for the order by relevance alone. */
  rank: number;
  /** The messages around it, and what people were called then. */
  context: SearchContext;
  /** From the homeserver: it shows its latest edit, whose ID is not known. */
  edited?: boolean;
  /** From the homeserver: the edit whose text is shown. */
  editId?: string;
  /** From the index: who changed it last, and its reactions with their counts. */
  indexed?: Pick<SearchHit, 'editedBy' | 'reactions'>;
};

/** Messages found in one room, one after another. The room can come again further down. */
export type RoomFindings = { roomId: string; messages: FoundMessage[] };

/** One page of what a search found. */
export type FoundPage = {
  rooms: RoomFindings[];
  /** The words to mark. */
  highlights: string[];
  /** Where the next page begins; the last one has none. */
  next?: string;
  /** The homeserver stopped short: more can match further back. */
  bounded?: boolean;
  /** When the oldest message the homeserver gave was sent. */
  reached?: number;
  /** By room, the change up to which the homeserver's results were checked. */
  seen?: Record<string, number>;
  /** The history of a room that was searched still came into the index. */
  filling?: boolean;
};
