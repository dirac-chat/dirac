import { useCallback } from 'react';
import { ArrangedPlace } from '../../backend/protocol.gen';
import { useCommand } from '../../backend/hooks';
import { AccountDataEvent } from '../../types/matrix/accountData';
import { InCinnySpacesContent, looseSpaces } from './useSidebarItems';
import { useAccountDataContent } from './useRooms';

/**
 * Moves a space or folder on the rail. The backend makes the move to the
 * arrangement the homeserver has, also after a restart; it resolves to whether
 * the move says anything for the arrangement as it is.
 */
export const useArrangeSpaces = (orphanSpaces: string[]) => {
  const command = useCommand();
  const content = useAccountDataContent<InCinnySpacesContent>(AccountDataEvent.CinnySpaces);

  return useCallback(
    (item: string, to: ArrangedPlace): Promise<boolean> =>
      command('account.arrange', {
        list: 'spaces',
        item,
        to,
        loose: looseSpaces(orphanSpaces, content),
      }).then(
        () => true,
        () => false
      ),
    [command, orphanSpaces, content]
  );
};
