import React from 'react';
import { Box, Text } from 'folds';
import { Link } from 'react-router-dom';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAuthFlow } from '../authFlow';
import { PasswordResetForm } from './PasswordResetForm';

/** The page for whoever forgot the password. */
export function ResetPassword() {
  const { server } = useServerInfo();
  const flow = useAuthFlow();
  return (
    <Box direction="Column" gap="400">
      <PasswordResetForm />
      <Text size="T300" align="Center">
        Remember your password? <Link to={flow.loginPath(server)}>Sign In</Link>
      </Text>
    </Box>
  );
}
