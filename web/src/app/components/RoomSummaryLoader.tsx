import { ReactNode, useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BackendError } from '../../backend/client';
import { useAccount, useCommand } from '../../backend/hooks';

/** What a homeserver tells about a room to someone who is not in it. */
export type IRoomSummary = {
  room_id: string;
  name?: string;
  topic?: string;
  avatar_url?: string;
  canonical_alias?: string;
  num_joined_members?: number;
  room_type?: string;
  join_rule?: string;
  membership?: string;
};

type RoomSummaryLoaderProps = {
  roomIdOrAlias: string;
  viaServers?: string[];
  children: (roomSummary?: IRoomSummary) => ReactNode;
};

export function RoomSummaryLoader({ roomIdOrAlias, viaServers, children }: RoomSummaryLoaderProps) {
  const command = useCommand();
  const account = useAccount();
  const via = viaServers?.join(' ') ?? '';

  const fetchSummary = useCallback(async () => {
    const room = encodeURIComponent(roomIdOrAlias);
    const query = via
      ? via.split(' ').map((server): [string, string] => ['via', server])
      : undefined;
    const get = (path: string) =>
      command('raw.request', {
        method: 'GET',
        path: `/_matrix/client${path}`,
        query,
      }) as Promise<IRoomSummary>;

    try {
      return await get(`/v1/room_summary/${room}`);
    } catch (error) {
      if (!(error instanceof BackendError && error.errcode === 'M_UNRECOGNIZED')) throw error;
    }

    const legacy = '/unstable/im.nheko.summary';
    try {
      return await get(`${legacy}/summary/${room}`);
    } catch (error) {
      if (!(error instanceof BackendError && error.errcode === 'M_UNRECOGNIZED')) throw error;
      return get(`${legacy}/rooms/${room}/summary`);
    }
  }, [command, roomIdOrAlias, via]);

  const { data } = useQuery({
    queryKey: [account, roomIdOrAlias, via, `summary`],
    queryFn: fetchSummary,
  });

  return children(data);
}
