export { EncryptedRoomIndexer } from './EncryptedRoomIndexer';
export { MessageIndexClient, getMessageIndexClient } from './MessageIndexClient';
export { BackfillManager, getBackfillManager, destroyBackfillManager } from './BackfillManager';
export { enableRoomBackfetch, requestRoomIndexReconcile } from './EncryptedRoomIndexer';
export { useEncryptedSearch } from './useEncryptedSearch';
export { useRoomIndexStatus } from './useRoomIndexStatus';
export {
  ENCRYPTED_SEARCH_DISABLED_REASON,
  ENCRYPTED_SEARCH_SIGNED_OUT_REASON,
  ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON,
  useEncryptedSearchAvailability,
} from './useEncryptedSearchAvailability';
export { extractIndexableEvent } from './eventExtractor';
export type {
  IndexableEvent,
  IndexedRoomStatusPage,
  IndexedRoomStatus,
  StoredMessage,
  RoomIndexStatus,
  WorkerRequest,
  WorkerResponse,
} from './types';
