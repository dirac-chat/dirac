import { useHomeNewChatSelected } from './useHomeSelected';

/**
 * Whether the old Direct tile of the rail shows as selected. Direct chats are
 * part of Home, which shows as selected for them; the tile keeps only the page
 * that starts a chat, until the new rail replaces it.
 */
export const useDirectSelected = (): boolean => useHomeNewChatSelected();
