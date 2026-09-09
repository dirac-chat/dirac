import { useState } from 'react';
import { useSettingsBackNav } from './useSettingsBackNav';

type SettingsNavigationOptions<Page> = {
  initialPage?: Page;
  defaultPage: Page;
  mobile: boolean;
  scope: string;
  requestClose: () => void;
};

/** Selection survives revealing the menu, just like the selected room does. */
export function useSettingsNavigation<Page>({
  initialPage,
  defaultPage,
  mobile,
  scope,
  requestClose,
}: SettingsNavigationOptions<Page>) {
  const [selectedPage, setSelectedPage] = useState<Page | undefined>(
    initialPage ?? (mobile ? undefined : defaultPage)
  );
  const [menuOpen, setMenuOpen] = useState(mobile && initialPage === undefined);
  const activePage = selectedPage ?? (mobile ? undefined : defaultPage);
  const pageOpen = activePage !== undefined && (!mobile || !menuOpen);
  const backToMenu = () => setMenuOpen(true);

  useSettingsBackNav({
    scope,
    mobile,
    pageOpen,
    closeSettings: requestClose,
    backToMenu,
  });

  return {
    activePage,
    pageOpen,
    setPageOpen: (open: boolean) => setMenuOpen(!open),
    selectPage: (page: Page) => {
      setSelectedPage(page);
      setMenuOpen(false);
    },
    handlePageRequestClose: mobile ? backToMenu : requestClose,
  };
}
