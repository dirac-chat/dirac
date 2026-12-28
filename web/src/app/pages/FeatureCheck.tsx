import React, { ReactNode, useEffect, useState } from 'react';
import { Box, Dialog, Text, config } from 'folds';
import { SplashScreen } from '../components/splash-screen';
import { checkIndexedDBSupport } from '../utils/featureCheck';

/** Shows the app, unless this browser window lets it keep nothing. */
export function FeatureCheck({ children }: { children: ReactNode }) {
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    checkIndexedDBSupport().then((supported) => setRefused(!supported));
  }, []);

  if (!refused) return children;
  return (
    <SplashScreen>
      <Dialog>
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Text>Browser storage unavailable</Text>
          <Text size="T300" priority="400">
            IndexedDB storage is unavailable in this browser window. Dirac needs it to keep your
            accounts and encryption keys. Allow site data or open a regular browser window.
          </Text>
          <Text size="T200">
            <a
              href="https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API"
              target="_blank"
              rel="noreferrer noopener"
            >
              What is IndexedDB?
            </a>
          </Text>
        </Box>
      </Dialog>
    </SplashScreen>
  );
}
