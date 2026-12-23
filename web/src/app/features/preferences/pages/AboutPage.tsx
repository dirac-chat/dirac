import React, { useEffect, useState } from 'react';
import { Icons, Text } from 'folds';
import { DiracMark } from '../../../components/dirac-mark';
import { UpdatesItem, chooseUpdates, followUpdates, openExternalUrl } from '../../../utils/desktop';
import { Act } from '../controls';
import { Row, Section, Toggle } from '../rows';
import { useSetting } from '../store';
import { Problem, useAct } from '../useAct';
import * as css from './about.css';

const SOURCE = 'https://github.com/dirac-chat/dirac';
const CINNY = 'https://github.com/cinnyapp/cinny';
const SDK = 'https://github.com/matrix-org/matrix-rust-sdk';

function Link({ to, children }: { to: string; children: string }) {
  return (
    <a
      href={to}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(evt) => {
        evt.preventDefault();
        openExternalUrl(to).catch(() => undefined);
      }}
    >
      {children}
    </a>
  );
}

/** The desktop app's own updater, as its tray menu has it. */
function Updates() {
  const [item, setItem] = useState<UpdatesItem>();
  const doing = useAct();
  useEffect(() => followUpdates(setItem), []);
  return (
    <Row s="updates" under={doing.problem && <Problem>{doing.problem}</Problem>}>
      <Act
        busy={doing.busy || item?.downloading}
        disabled={!item?.enabled}
        onClick={() => doing.run(chooseUpdates)}
      >
        {item?.label ?? 'Check now'}
      </Act>
    </Row>
  );
}

/** What Dirac is, who made what of it, and the switch for developers. */
export function AboutPage() {
  const [developer, setDeveloper] = useSetting('developerTools');
  return (
    <>
      <Section title="Dirac">
        <div className={css.Brand}>
          <DiracMark size={44} label="Dirac" />
          <div>
            <Text size="H4">Dirac</Text>
            <Text size="T300" priority="300">
              Version {__APP_VERSION__}
            </Text>
          </div>
        </div>
        <Updates />
        <Row title="Source code and releases">
          <Act icon={Icons.Code} onClick={() => openExternalUrl(SOURCE).catch(() => undefined)}>
            Source
          </Act>
          <Act
            icon={Icons.Download}
            onClick={() => openExternalUrl(`${SOURCE}/releases`).catch(() => undefined)}
          >
            Releases
          </Act>
        </Row>
      </Section>
      <Section title="Credits">
        <Text as="p" size="T300" className={css.Credits}>
          Published by Marduk Institute, LLC and licensed under AGPL-3.0-only. The web client
          includes code from <Link to={CINNY}>Cinny</Link>, © Ajay Bura and contributors, licensed
          under AGPL-3.0-only. The backend is built on <Link to={SDK}>matrix-rust-sdk</Link>,
          licensed under Apache-2.0.
        </Text>
      </Section>
      <Section title="For developers">
        <Toggle s="developer" value={developer} onChange={setDeveloper} />
      </Section>
    </>
  );
}
