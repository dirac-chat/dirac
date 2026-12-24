import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { Box, Button, Text, color } from 'folds';
import { useAppBackend } from '../../components/BackendLoader';
import { asksAboutEncryption, goOnWithoutEncryption } from './withoutEncryption';

type EncryptionNoticeProps = {
  /** The homeserver as it was typed or picked. */
  server: string;
  /** Where that led. */
  baseUrl: string;
  children: ReactNode;
};

/**
 * Around what a homeserver's sign-in page offers: where nothing encrypts the
 * way to the homeserver at `baseUrl`, or did as it was looked up, it says so
 * first, and the page comes once the user chose to go on.
 */
export function EncryptionNotice({ server, baseUrl, children }: EncryptionNoticeProps) {
  const backend = useAppBackend();
  const asks = () => asksAboutEncryption(server, baseUrl, backend.accounts.all());
  const [asking, setAsking] = useState(asks);
  // Looked up again, the same name may lead to another homeserver.
  const [askedFor, setAskedFor] = useState(baseUrl);
  if (askedFor !== baseUrl) {
    setAskedFor(baseUrl);
    setAsking(asks());
  }
  const page = useRef<HTMLDivElement>(null);
  const goesOn = useRef(false);
  useEffect(() => {
    // The button that had the focus is gone.
    if (asking || !goesOn.current) return;
    goesOn.current = false;
    page.current?.querySelector('input')?.focus();
  }, [asking]);

  if (!asking) return <div ref={page}>{children}</div>;
  const { host } = new URL(baseUrl);
  return (
    <Box direction="Column" gap="400" data-testid="without-encryption">
      <Text role="alert" size="T300" style={{ color: color.Critical.Main }}>
        {asking === 'connection'
          ? `The connection to ${host} is not encrypted. Others on the way there can read your password, and every message that is not end-to-end encrypted.`
          : `${
              new URL(server).host
            } was looked up without encryption and led to ${host}. Someone on the network could have changed that to get your password.`}
      </Text>
      <Button
        variant="Critical"
        fill="Soft"
        size="500"
        outlined
        onClick={() => {
          goOnWithoutEncryption(baseUrl);
          goesOn.current = true;
          setAsking(undefined);
        }}
      >
        <Text as="span" size="B500">
          {asking === 'connection' ? 'Sign In Without Encryption' : 'Sign In Anyway'}
        </Text>
      </Button>
    </Box>
  );
}
