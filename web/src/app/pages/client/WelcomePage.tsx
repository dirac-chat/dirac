import React from 'react';
import { Box, Button, Icon, Icons, Text, config, toRem } from 'folds';
import { Page, PageHero, PageHeroSection } from '../../components/page';
import { useClientConfig, clientDisplayName } from '../../hooks/useClientConfig';
import { DiracMark } from '../../components/dirac-mark';
import { Garland, WinterLogo, WinterPage } from '../../styles/christmas.css';

export function WelcomePage() {
  const displayName = clientDisplayName(useClientConfig());

  return (
    <Page className={`${Garland} ${WinterPage}`}>
      <Box
        grow="Yes"
        style={{ padding: config.space.S400, paddingBottom: config.space.S700 }}
        alignItems="Center"
        justifyContent="Center"
      >
        <PageHeroSection>
          <PageHero
            icon={
              <span className={WinterLogo}>
                <DiracMark size={70} label={`${displayName} Logo`} />
              </span>
            }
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
