import { Button, Text } from 'folds';
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { SplashScreen } from '../components/splash-screen';
import { getHomePath } from './pathUtils';
import { AuthRouteThemeManager } from './ThemeManager';

/** An address that no page has, and the way out of it. */
export function PageNotFound() {
  const navigate = useNavigate();

  return (
    <AuthRouteThemeManager>
      <SplashScreen>
        <Text as="h1" size="H4" align="Center">
          Page not found
        </Text>
        <Button
          variant="Primary"
          size="400"
          radii="300"
          // In the place of the wrong address, so that Back does not lead to it.
          onClick={() => navigate(getHomePath(), { replace: true })}
        >
          <Text as="span" size="B400">
            Go to Home
          </Text>
        </Button>
      </SplashScreen>
    </AuthRouteThemeManager>
  );
}
