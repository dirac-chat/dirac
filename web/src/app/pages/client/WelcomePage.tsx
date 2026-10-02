import React from 'react';
import { Box, Button, Icon, Icons, Text, config, toRem } from 'folds';
import { Page, PageHero, PageHeroSection } from '../../components/page';
import { useClientConfig, clientDisplayName } from '../../hooks/useClientConfig';
import CinnySVG from '../../../../public/res/svg/cinny.svg';

export function WelcomePage() {
  const displayName = clientDisplayName(useClientConfig());

  return (
    <Page>
      <Box
        grow="Yes"
        style={{ padding: config.space.S400, paddingBottom: config.space.S700 }}
        alignItems="Center"
        justifyContent="Center"
      >
        <PageHeroSection>
          <PageHero
            icon={<img width="70" height="70" src={CinnySVG} alt={`${displayName} Logo`} />}
            title={`Welcome to ${displayName}`}
            subTitle={
              <span>
                A Matrix chat client. See the{' '}
                <a
                  href="https://github.com/dirac-chat/dirac/releases"
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  latest release
                </a>
              </span>
            }
          >
            <Box justifyContent="Center">
              <Box grow="Yes" style={{ maxWidth: toRem(300) }} direction="Column" gap="300">
                <Button
                  as="a"
                  href="https://github.com/dirac-chat/dirac"
                  target="_blank"
                  rel="noreferrer noopener"
                  before={<Icon size="200" src={Icons.Code} />}
                >
                  <Text as="span" size="B400" truncate>
                    Source Code
                  </Text>
                </Button>
              </Box>
            </Box>
          </PageHero>
        </PageHeroSection>
      </Box>
    </Page>
  );
}
