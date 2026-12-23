import React from 'react';
import { useBackend } from '../../../../backend/hooks';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { downgradedPushes } from '../../../utils/androidNotifications';
import { diagnosticsReport, stallsReport } from '../../../utils/diagnostics';
import { copyText } from '../../../utils/dom';
import { Act } from '../controls';
import { usePlatform } from '../platform';
import { Row } from '../rows';
import { Problem, useAct } from '../useAct';
import { useSettingsAccounts } from '../useSettingsAccounts';

/** Copies what this window saw go wrong, without texts, names or addresses. */
export function Diagnostics() {
  const backend = useBackend();
  const accounts = useSettingsAccounts();
  const android = usePlatform() === 'android';
  const copying = useAct();
  const [copied, setCopied] = useTimeoutToggle();
  const copy = async () => {
    const [lowered, stalls] = await Promise.all([
      android ? downgradedPushes().catch(() => undefined) : undefined,
      Promise.all(
        accounts.map(async ({ account }) => ({
          account,
          stalls: await backend.request('session.syncStalls', {}, account).catch(() => []),
        }))
      ),
    ]);
    const report = { ...diagnosticsReport(lowered), stalls: stallsReport(stalls) };
    if (!(await copyText(JSON.stringify(report, null, 2)))) {
      throw new Error('It could not be copied.');
    }
    setCopied();
  };
  return (
    <Row
      s="diagnostics"
      note="What this window saw of its connection and its pictures, for a report. Without messages, names or addresses."
      under={copying.problem && <Problem>{copying.problem}</Problem>}
    >
      <Act label="Copy the diagnostics" busy={copying.busy} onClick={() => copying.run(copy)}>
        {copied ? 'Copied' : 'Copy'}
      </Act>
    </Row>
  );
}
