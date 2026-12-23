import React, { useEffect, useState } from 'react';
import { Icons, Text } from 'folds';
import { useLicenses } from '../../../components/licenses-view';
import { DiracMark } from '../../../components/dirac-mark';
import { appAnswers, appCommand } from '../../../host/ways';
import { TERMS_URL } from '../../../pages/auth/TermsNotice';
import { UpdatesItem, chooseUpdates, followUpdates, openExternalUrl } from '../../../utils/desktop';
import { Act } from '../controls';
import { WebLink } from '../links';
import { Row, Section, Toggle } from '../rows';
import { useSetting } from '../../../state/preferences';
import { Problem, useAct } from '../useAct';
import * as css from './about.css';

const SOURCE = 'https://github.com/dirac-chat/dirac';
const CINNY = 'https://github.com/cinnyapp/cinny';
const SDK = 'https://github.com/matrix-org/matrix-rust-sdk';

const PRIVACY = 'https://dirac.chat/privacy.html';

/** The version of the app installed, which may show a newer page than its own. */
const useAppVersion = (): string => {
  const [version, setVersion] = useState(__APP_VERSION__);
  useEffect(() => {
    if (!appAnswers()) return;
    appCommand<string>('plugin:app|version').then(setVersion, () => undefined);
  }, []);
  return version;
};

const open = (url: string) => () => {
  openExternalUrl(url).catch(() => undefined);
};

/** The desktop app's own updater, as its tray menu has it. */
function Updates() {
  const [item, setItem] = useState<UpdatesItem>();
  const doing = useAct();
  useEffect(() => followUpdates(setItem), []);
  // One installed by the system's packages is updated by them.
  if (!item) return null;
  return (
    <Row
      s="updates"
      note={item.byStore && `They come from the ${item.byStore}.`}
      under={doing.problem && <Problem>{doing.problem}</Problem>}
    >
      <Act
        busy={doing.busy || item.downloading}
        disabled={!item.enabled}
        onClick={() => doing.run(chooseUpdates)}
      >
        {item.label}
      </Act>
    </Row>
  );
}

/** What Dirac is, who made what of it, and the switch for developers. */
export function AboutPage() {
  const [developer, setDeveloper] = useSetting('developerTools');
  const version = useAppVersion();
  const licenses = useLicenses();
  return (
    <>
      <Section title="Dirac">
        <div className={css.Brand}>
          <DiracMark size={44} label="Dirac" />
          <div className={css.Version}>
            <Text size="H4">Dirac</Text>
            <Text size="T300" priority="300">
              Version {version}
              {__APP_COMMIT__ && (
                <>
                  {', '}
                  <WebLink to={`${SOURCE}/commit/${__APP_COMMIT__}`}>
                    {__APP_COMMIT__.slice(0, 7)}
                  </WebLink>
                </>
              )}
            </Text>
          </div>
        </div>
        <Updates />
        <Row title="Source code and releases">
          <Act icon={Icons.Code} onClick={open(SOURCE)}>
            Source
          </Act>
          <Act icon={Icons.Download} onClick={open(`${SOURCE}/releases`)}>
            Releases
          </Act>
        </Row>
        <Row
          title="Privacy and terms"
          note="Messages, rooms and profiles come from the Matrix homeservers you connect to. They are run by others, and their rules apply."
        >
          <Act onClick={open(PRIVACY)}>Privacy policy</Act>
          <Act onClick={open(TERMS_URL)}>Terms of use</Act>
        </Row>
      </Section>
      <Section title="Credits">
        <Text as="p" size="T300" className={css.Credits}>
          Published by Marduk Institute, LLC and licensed under AGPL-3.0-only. The web client
          includes code from <WebLink to={CINNY}>Cinny</WebLink>, © Ajay Bura and contributors,
          licensed under AGPL-3.0-only. The backend is built on{' '}
          <WebLink to={SDK}>matrix-rust-sdk</WebLink>, licensed under Apache-2.0.
        </Text>
        <Row title="All licenses">
          <Act label="Open all licenses" onClick={licenses.open}>
            Open
          </Act>
        </Row>
        {licenses.view}
      </Section>
      <Section title="For developers">
        <Toggle s="developer" value={developer} onChange={setDeveloper} />
      </Section>
    </>
  );
}
