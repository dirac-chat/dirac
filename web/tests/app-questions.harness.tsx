// What the desktop app asks in its views (`AppQuestions`), beside the rail's
// update tile and a message box, or alone in the small window of its tray
// menu. The suite (`app-questions.browser.mjs`) plays the app
// (`support/mockApp.ts`). `?theme=` is `dark` or `light`.
import { playedView } from './support/mockApp';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import React from 'react';
import { createRoot } from 'react-dom/client';

const params = new URLSearchParams(window.location.search);
const dark = params.get('theme') !== 'light';
localStorage.setItem(
  'settings',
  JSON.stringify({ useSystemTheme: false, themeId: dark ? 'dark-theme' : 'light-theme' })
);

const connection: { lost: (lost: boolean) => void } = { lost: () => undefined };
declare global {
  interface Window {
    appConnection: typeof connection;
  }
}
window.appConnection = connection;

const start = async () => {
  if (playedView === 'questions') {
    await import('../src/questionWindow');
    return;
  }
  const [
    { Box, OverlayContainerProvider, Text, TooltipContainerProvider, configClass, varsClass },
    { AppQuestions },
    { DesktopExternalLinkManager },
    { DesktopUpdateTab },
    { ScreenSizeProvider, useScreenSize },
    { UnAuthRouteThemeManager },
    { setServerConnection },
    { onUpdateReload },
  ] = await Promise.all([
    import('folds'),
    import('../src/app/components/app-question'),
    import('../src/app/components/DesktopExternalLinkManager'),
    import('../src/app/pages/client/sidebar/UpdateTab'),
    import('../src/app/hooks/useScreenSize'),
    import('../src/app/pages/ThemeManager'),
    import('../src/app/state/serverConnection'),
    import('../src/app/state/updateCarry'),
  ]);
  connection.lost = (lost) => setServerConnection(lost ? 'lost' : 'open');
  document.body.classList.add(configClass, varsClass);
  // What the composer hands over before a reload.
  onUpdateReload(() => ({
    draft: {
      key: 'draft',
      text: [
        {
          type: 'paragraph',
          children: [{ text: document.querySelector('textarea')?.value ?? '' }],
        } as never,
      ],
    },
  }));

  function Page() {
    const portal = document.getElementById('portalContainer') ?? undefined;
    return (
      <TooltipContainerProvider value={portal}>
        <OverlayContainerProvider value={portal}>
          <ScreenSizeProvider value={useScreenSize()}>
            <UnAuthRouteThemeManager />
            <DesktopExternalLinkManager />
            <AppQuestions />
            <Box style={{ height: '100vh' }}>
              <Box direction="Column" style={{ padding: '8px' }}>
                <DesktopUpdateTab />
              </Box>
              <Box grow="Yes" direction="Column" justifyContent="End" gap="200">
                <Text>The end of the room</Text>
                <textarea aria-label="Message" rows={2} />
              </Box>
            </Box>
          </ScreenSizeProvider>
        </OverlayContainerProvider>
      </TooltipContainerProvider>
    );
  }
  createRoot(document.getElementById('root') as HTMLElement).render(<Page />);
};
start();
