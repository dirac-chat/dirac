/** How many events the backend's search index asks for in one page of a room's history. */
const PAGE_SIZES = ['100', '250'];

/** Whether a request is the search index asking for a page of this room's history. */
export const asksForHistory = (method, url, roomId) =>
  method === 'GET' &&
  decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/messages`) &&
  PAGE_SIZES.includes(url.searchParams.get('limit'));
