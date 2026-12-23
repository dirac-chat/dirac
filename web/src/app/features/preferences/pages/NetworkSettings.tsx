import React, { useState } from 'react';
import { Icons } from 'folds';
import { PROXY_UNSUPPORTED_MESSAGE } from '../../../components/ProxyUrlForm';
import { DesktopSettings, restartApp, setCallsDisabled, setProxyUrl } from '../../../utils/desktop';
import { Act, PlainValue, Segments, TextValue } from '../controls';
import { Row, Section, StateIcon, Toggle } from '../rows';
import { Problem, useAct } from '../useAct';

function ProxySetting({ app }: { app: DesktopSettings }) {
  const kept = app.proxyUrl ?? '';
  // Chosen, before an address is kept.
  const [wanted, setWanted] = useState(false);
  const [saving, restarting] = [useAct('Saved'), useAct()];
  const uses = kept !== '' || wanted;

  if (!app.proxySupported) {
    return (
      <Row s="proxy" note={PROXY_UNSUPPORTED_MESSAGE}>
        <PlainValue>None</PlainValue>
      </Row>
    );
  }
  return (
    <>
      <Row
        s="proxy"
        below
        under={
          uses ? (
            <TextValue
              label="Address of the proxy"
              placeholder="socks5h://127.0.0.1:9050"
              value={kept}
              busy={saving.busy}
              problem={saving.problem}
              onSave={(address) => {
                if (address) saving.run(() => setProxyUrl(address));
              }}
            />
          ) : (
            <Problem>{saving.problem}</Problem>
          )
        }
      >
        <Segments
          label="Proxy"
          value={uses ? 'use' : 'none'}
          options={[
            { value: 'none', label: 'None' },
            { value: 'use', label: 'Use one' },
          ]}
          onChange={(next) => {
            setWanted(next === 'use');
            if (next === 'none' && kept) saving.run(() => setProxyUrl(null));
          }}
        />
      </Row>
      {app.proxyRestartRequired && (
        <Row
          before={<StateIcon />}
          title="Dirac has to restart"
          note={
            kept
              ? 'Until then it goes on without the new proxy.'
              : 'Until then it goes on through the proxy it started with.'
          }
          under={restarting.problem && <Problem>{restarting.problem}</Problem>}
        >
          <Act
            tone="Primary"
            icon={Icons.Reload}
            busy={restarting.busy}
            onClick={() => restarting.run(restartApp)}
          >
            Restart now
          </Act>
        </Row>
      )}
    </>
  );
}

/** How the desktop app reaches the network. */
export function NetworkSettings({ app }: { app: DesktopSettings }) {
  const calls = useAct();
  return (
    <Section title="Network">
      <ProxySetting app={app} />
      <Toggle
        s="noCalls"
        value={!app.callsDisabled}
        disabled={calls.busy}
        onChange={(allow) => calls.run(() => setCallsDisabled(!allow))}
        under={calls.problem && <Problem>{calls.problem}</Problem>}
      />
    </Section>
  );
}
