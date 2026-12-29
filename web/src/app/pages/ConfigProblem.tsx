import React from 'react';
import { Box, Button, Dialog, Text, color, config } from 'folds';
import { SplashScreen } from '../components/splash-screen';

type ConfigConfigErrorProps = {
  error: unknown;
  retry: () => void;
  ignore: () => void;
};

const messageOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('message' in error)) return undefined;
  return typeof error.message === 'string' ? error.message : undefined;
};

/** The start page while the app's configuration cannot be had. */
export function ConfigConfigError({ error, retry, ignore }: ConfigConfigErrorProps) {
  const message = messageOf(error);
  return (
    <SplashScreen>
      <Dialog>
        <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
          <Box direction="Column" gap="100">
            <Text>Failed to load client configuration file.</Text>
            {message && (
              <Text size="T300" style={{ color: color.Critical.Main }}>
                {message}
              </Text>
            )}
          </Box>
          <Button variant="Critical" onClick={retry}>
            <Text as="span" size="B400">
              Retry
            </Text>
          </Button>
          <Button variant="Critical" fill="Soft" onClick={ignore}>
            <Text as="span" size="B400">
              Continue
            </Text>
          </Button>
        </Box>
      </Dialog>
    </SplashScreen>
  );
}
