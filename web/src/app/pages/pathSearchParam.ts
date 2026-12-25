import type { _RoomSearchParams } from './paths';

export const getRoomSearchParams = (searchParams: URLSearchParams): _RoomSearchParams => ({
  viaServers: searchParams.get('viaServers') ?? undefined,
  thread: searchParams.get('thread') ?? undefined,
});
