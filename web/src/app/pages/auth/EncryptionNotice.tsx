import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Box, Button, Text, color } from 'folds';
import { useAppBackend } from '../../components/BackendLoader';
import { asksAboutEncryption, goOnWithoutEncryption } from './withoutEncryption';

/**
 * Around what a homeserver's sign-in page offers: where nothing encrypts the
 * way to the homeserver at `baseUrl`, it says so first, and the page comes
 * once the user chose to go on.
 */
export function EncryptionNotice({ baseUrl, children }: { baseUrl: string; children: ReactNode }) {
  const backend = useAppBackend();
  const [asking, setAsking] = useState(() => asksAboutEncryption(baseUrl, backend.accounts.all()));
  const page = useRef<HTMLDivElement>(null);
  const goesOn = useRef(false);
  useEffect(() => {
    // The button that had the focus is gone.
    if (!asking && goesOn.current) page.current?.querySelector('input')?.focus();
  }, [asking]);

  if (!asking) return <div ref={page}>{children}</div>;
  return (
    <Box direction="Column" gap="400" data-testid="without-encryption">
      <Text role="alert" size="T300" style={{ color: color.Critical.Main }}>
        {`The connection to ${
          new URL(baseUrl).host
        } is not encrypted. Others on the way there can read your password, and every message that is not end-to-end encrypted.`}
      </Text>
      <Button
        variant="Critical"
        fill="Soft"
        size="500"
        outlined
        onClick={() => {
          goOnWithoutEncryption(baseUrl);
          goesOn.current = true;
          setAsking(false);
        }}
      >
        <Text as="span" size="B500">
          Sign In Without Encryption
        </Text>
      </Button>
    </Box>
  );
}
