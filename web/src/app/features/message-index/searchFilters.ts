import { normalizeIndexQuery } from './searchText';
import type { ReactionSearchFilter, SearchOptions } from './types';

function applyReactionFilters(
  filters: string[],
  bind: Array<string | number>,
  reactions?: ReactionSearchFilter
): void {
  if (!reactions || reactions.predicates.length === 0) return;

  const predicateClauses = reactions.predicates.flatMap((predicate) => {
    const canonicalKeys =
      predicate.reactions
        ?.map((reaction) => reaction.canonicalKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0) ?? [];
    const hasCanonicalKey = canonicalKeys.length > 0;
    const hasSender = typeof predicate.sender === 'string' && predicate.sender.length > 0;

    if (!hasCanonicalKey && !hasSender) return [];

    if (hasCanonicalKey && hasSender) {
      const placeholders = canonicalKeys.map(() => '?').join(', ');
      bind.push(...canonicalKeys, predicate.sender as string);
      return [
        `EXISTS (
          SELECT 1
          FROM event_reactions er
          WHERE er.target_event_id = e.event_id
            AND er.reaction_canonical_key IN (${placeholders})
            AND er.sender = ?
        )`,
      ];
    }

    if (hasCanonicalKey) {
      const placeholders = canonicalKeys.map(() => '?').join(', ');
      bind.push(...canonicalKeys);
      return [
        `EXISTS (
          SELECT 1
          FROM event_reaction_summary ers
          WHERE ers.target_event_id = e.event_id
            AND ers.reaction_canonical_key IN (${placeholders})
        )`,
      ];
    }

    bind.push(predicate.sender as string);
    return [
      `EXISTS (
        SELECT 1
        FROM event_reactions er
        WHERE er.target_event_id = e.event_id
          AND er.sender = ?
      )`,
    ];
  });

  if (predicateClauses.length > 0) {
    filters.push(`(${predicateClauses.join(' OR ')})`);
  }
}

function applyDomainFilters(
  filters: string[],
  bind: Array<string | number>,
  domains?: string[]
): void {
  if (!domains || domains.length === 0) return;

  const normalizedDomains = domains
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain.length > 0);
  if (normalizedDomains.length === 0) return;

  const placeholders = normalizedDomains.map(() => '?').join(', ');
  filters.push(
    `EXISTS (
      SELECT 1
      FROM event_urls eu
      WHERE eu.event_id = e.event_id
        AND eu.url_domain IN (${placeholders})
    )`
  );
  bind.push(...normalizedDomains);
}

function applyTypeFilters(
  filters: string[],
  bind: Array<string | number>,
  hasTypes?: string[]
): void {
  if (!hasTypes || hasTypes.length === 0) return;

  const typeFilters: string[] = [];
  const msgtypes = Array.from(
    new Set(
      hasTypes.flatMap((hasType) => {
        if (hasType === 'image') return ['m.image'];
        if (hasType === 'video') return ['m.video'];
        if (hasType === 'audio') return ['m.audio'];
        if (hasType === 'file') return ['m.file'];
        if (hasType === 'location') return ['m.location'];
        return [];
      })
    )
  );

  if (msgtypes.length > 0) {
    const placeholders = msgtypes.map(() => '?').join(', ');
    typeFilters.push(`e.msgtype IN (${placeholders})`);
    bind.push(...msgtypes);
  }

  if (hasTypes.includes('sticker')) {
    typeFilters.push('e.has_sticker = 1');
  }
  if (hasTypes.includes('url')) {
    typeFilters.push('e.has_url = 1');
  }
  if (hasTypes.includes('poll')) {
    typeFilters.push('e.has_poll = 1');
  }

  if (typeFilters.length > 0) {
    filters.push(`(${typeFilters.join(' OR ')})`);
  }
}

export function buildSearchFilter(options: SearchOptions) {
  const {
    roomIds,
    query: searchQuery,
    senders,
    mentionedUser,
    mentionedRoom,
    mentionedUserIds,
    domains,
    hasTypes,
    reactions,
    afterTs,
    beforeTs,
  } = options;
  const roomPlaceholders = roomIds.map(() => '?').join(', ');
  const useFullTextSearch = searchQuery.trim().length > 0;
  const filters = [`e.room_id IN (${roomPlaceholders})`];
  const baseBind: Array<string | number> = [...roomIds];

  if (useFullTextSearch) {
    filters.push('events_fts MATCH ?');
    baseBind.push(normalizeIndexQuery(searchQuery));
  }

  if (senders && senders.length > 0) {
    const senderPlaceholders = senders.map(() => '?').join(', ');
    filters.push(`e.sender IN (${senderPlaceholders})`);
    baseBind.push(...senders);
  }

  if (mentionedUser) {
    filters.push('e.mentions_user = 1');
  }

  if (mentionedRoom) {
    filters.push('e.mentions_room = 1');
  }

  if (mentionedUserIds && mentionedUserIds.length > 0) {
    const mentionPlaceholders = mentionedUserIds.map(() => '?').join(', ');
    filters.push(
      `EXISTS (
        SELECT 1
        FROM event_mentions em
        WHERE em.event_id = e.event_id
          AND em.mentioned_user_id IN (${mentionPlaceholders})
      )`
    );
    baseBind.push(...mentionedUserIds);
  }

  applyTypeFilters(filters, baseBind, hasTypes);
  applyDomainFilters(filters, baseBind, domains);
  applyReactionFilters(filters, baseBind, reactions);

  if (typeof afterTs === 'number' && Number.isFinite(afterTs)) {
    filters.push('e.origin_server_ts >= ?');
    baseBind.push(afterTs);
  }

  if (typeof beforeTs === 'number' && Number.isFinite(beforeTs)) {
    filters.push('e.origin_server_ts <= ?');
    baseBind.push(beforeTs);
  }

  return { where: filters.join(' AND '), bind: baseBind, useFullTextSearch };
}
