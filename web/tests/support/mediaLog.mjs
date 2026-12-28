// What LiveKit's server writes of who left it, and why.

/**
 * Everybody the server let go, by its log: when, the identity, and its reason
 * (`PEER_CONNECTION_DISCONNECTED`: their connection was lost; `NEGOTIATE_FAILED`,
 * `CLIENT_REQUEST_LEAVE`, `DUPLICATE_IDENTITY` and others).
 *
 * @param {string} text
 * @returns {{ at: number, identity: string, reason: string }[]}
 */
export const closings = (text) =>
  text.split('\n').flatMap((line) => {
    if (!line.includes('\tparticipant closing\t')) return [];
    try {
      const { participant: identity, reason } = JSON.parse(line.slice(line.indexOf('{')));
      return [{ at: Date.parse(line.slice(0, line.indexOf('\t'))), identity, reason }];
    } catch {
      // The last line may be half written.
      return [];
    }
  });
