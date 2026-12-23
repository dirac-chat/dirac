type Keyed = { id: string; eventId?: string };

/**
 * What names an item also in a timeline made again, which gives out other
 * item IDs (the backend started over): its event, or the item itself while it
 * has none.
 */
export const itemKey = ({ id, eventId }: Keyed): string => eventId || id;

/** Whether `key` (from `itemKey`, maybe before there was an event ID) names this item. */
export const hasKey = ({ id, eventId }: Keyed, key: string): boolean =>
  eventId === key || id === key;

/** A row in the page, for finding it again. */
export type RowRef = { id: string; eventId?: string };

export const rowRefOf = ({ dataset }: HTMLElement): RowRef => ({
  id: dataset.itemId ?? '',
  eventId: dataset.messageId,
});

/** The element of a row, by its event if it had one. */
export const rowElement = (content: HTMLElement, { id, eventId }: RowRef): HTMLElement | null =>
  content.querySelector<HTMLElement>(
    eventId
      ? `[data-item-id][data-message-id="${CSS.escape(eventId)}"]`
      : `[data-item-id="${CSS.escape(id)}"]`
  );

/**
 * The React keys of the rows. A row keeps its own for as long as it is shown:
 * its event's, also when the timeline is made again; for a message shown
 * before it had an event ID its item's, also once it has one.
 */
export class RowKeys {
  /** Items shown before they had an event ID. */
  private readonly echoes = new Set<string>();

  /** The item each of their events is known by. */
  private readonly echoOf = new Map<string, string>();

  of({ id, eventId }: Keyed): string {
    if (!eventId) {
      this.echoes.add(id);
      return id;
    }
    const known = this.echoOf.get(eventId);
    if (known !== undefined) return known;
    // Only the first event of an item: made again, the timeline counts anew.
    if (!this.echoes.delete(id)) return eventId;
    this.echoOf.set(eventId, id);
    return id;
  }
}
