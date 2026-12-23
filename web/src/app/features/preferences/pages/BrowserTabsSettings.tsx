import React, { useEffect, useState } from 'react';
import { Icons } from 'folds';
import { SERVER_BASE } from '../../../../backend/serverHost';
import { backendRuns } from '../../../host/ways';
import {
  BrowserTabsStatus,
  followBrowserTabs,
  openInBrowser,
  setBrowserTabsEnabled,
  turnOnBrowserHttps,
} from '../../../utils/desktop';
import type { SettingId } from '../catalogue';
import { Act } from '../controls';
import { Question } from '../Question';
import { Row, Section, StateIcon } from '../rows';
import { Problem, useAct } from '../useAct';

function TabsState({ status }: { status: BrowserTabsStatus }) {
  const [out, https] = [useAct(), useAct()];
  const [asking, setAsking] = useState(false);
  const secure = status.https === 'on' ? 'Over HTTPS, on' : 'On';
  const asks = status.https === 'unasked' || status.https === 'declined';
  // This page may be one of the tabs itself.
  const isTab = backendRuns() === 'server';
  return (
    <>
      <Row
        before={<StateIcon good={status.listening} />}
        title={status.listening ? 'Browser tabs are on' : 'Browser tabs cannot connect'}
        note={
          status.listening
            ? `${secure} port ${status.port}. Only this computer can connect.`
            : status.problem
        }
      >
        <Act
          tone="Critical"
          onClick={() => {
            out.clear();
            setAsking(true);
          }}
        >
          Sign out tabs…
        </Act>
      </Row>
      {asking && (
        <Question
          title="Sign out browser tabs?"
          act="Sign out"
          doing={out}
          onAct={() => out.run(() => setBrowserTabsEnabled(false))}
          onClose={() => setAsking(false)}
        >
          {isTab
            ? 'Dirac closes in every tab, this one too. Your accounts stay signed in in the desktop app.'
            : 'Dirac closes in every tab. Your accounts stay signed in here.'}
        </Question>
      )}
      {asks && (
        <Row
          title="Use HTTPS"
          note="Your system asks whether to trust a certificate that Dirac makes for this computer alone."
          under={https.problem && <Problem>{https.problem}</Problem>}
        >
          <Act
            busy={https.busy}
            label="Turn on HTTPS"
            onClick={() => https.run(turnOnBrowserHttps)}
          >
            Turn on
          </Act>
        </Row>
      )}
    </>
  );
}

/** Ends what this browser may do; the page it comes back with asks to sign in again. */
export function SignOutRow({ s, act }: { s: SettingId; act: string }) {
  return (
    <Row s={s}>
      <form method="post" action={`${SERVER_BASE}/signout`}>
        <Act tone="Critical" submit>
          {act}
        </Act>
      </form>
    </Row>
  );
}

/** The desktop app in tabs of the web browser. */
export function BrowserTabsSettings() {
  const [status, setStatus] = useState<BrowserTabsStatus>();
  const opening = useAct();
  useEffect(() => followBrowserTabs(setStatus), []);
  return (
    <Section title="Browser tabs">
      <Row s="browserTabs" under={opening.problem && <Problem>{opening.problem}</Problem>}>
        <Act
          icon={Icons.External}
          busy={opening.busy}
          label="Open Dirac in your browser"
          onClick={() => opening.run(() => openInBrowser())}
        >
          Open
        </Act>
      </Row>
      {status?.enabled && <TabsState status={status} />}
      <SignOutRow s="disconnect" act="Disconnect" />
    </Section>
  );
}
