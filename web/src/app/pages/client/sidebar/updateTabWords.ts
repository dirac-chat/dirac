export type UpdateTabState = 'available' | 'urgent' | 'reloading' | 'waiting';

/** What the tile says, in its tooltip and to a screen reader. */
export function updateTabWords(
  state: UpdateTabState,
  version: string | null,
  failed: boolean
): { title: string; detail: string } {
  const named = version ? `Dirac ${version}` : 'A new version of Dirac';
  switch (state) {
    case 'reloading':
      return { title: 'Updating', detail: `Reloading into ${version ?? 'the new version'}` };
    case 'waiting':
      return {
        title: 'Updating',
        detail: 'Waiting for messages and files still being sent, then reloading',
      };
    case 'urgent':
      return {
        title: 'Reload to Update',
        detail: failed
          ? 'Part of Dirac failed to load. Reload to keep it working.'
          : `${named} is out. Reload soon: parts of this version may stop loading.`,
      };
    default:
      return { title: 'Update Ready', detail: `${named} · Click to reload` };
  }
}
