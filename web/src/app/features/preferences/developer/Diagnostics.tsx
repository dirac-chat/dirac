import React, { useEffect, useRef } from 'react';
import { useBackend } from '../../../../backend/hooks';
import { usePageVisible } from '../../../hooks/usePageVisible';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { DowngradedPushes, downgradedPushes } from '../../../utils/androidNotifications';
import { diagnosticsReport, stallsReport } from '../../../utils/diagnostics';
import { copyText } from '../../../utils/dom';
import { getMediaCacheStats } from '../../../utils/media-cache';
import { objectUrlStats } from '../../../utils/media/objectUrls';
import { Act } from '../controls';
import { usePlatform } from '../platform';
import { Row } from '../rows';
import { Problem, useAct } from '../useAct';
import { useSettingsAccounts } from '../useSettingsAccounts';

const ASK_MS = 10_000;

type Asked = { stalls: Parameters<typeof stallsReport>[0]; lowered?: DowngradedPushes };

/**
 * What the apps and the backend recorded, asked for ahead of the click: a
 * browser lets a page copy only while the click lasts.
 */
const useAsked = () => {
  const backend = useBackend();
  const accounts = useSettingsAccounts();
  const android = usePlatform() === 'android';
  const visible = usePageVisible();
  const asked = useRef<Asked>({ stalls: [] });
  const ids = accounts.map((one) => one.account).join(' ');
  useEffect(() => {
    if (!visible) return undefined;
    let gone = false;
    const note = (part: Partial<Asked>) => {
      if (!gone) asked.current = { ...asked.current, ...part };
    };
    const ask = () => {
      const all = ids.split(' ').map(async (account) => ({
        account,
        stalls: await backend.request('session.syncStalls', {}, account).catch(() => []),
      }));
      Promise.all(all).then((stalls) => note({ stalls }));
      if (android)
        downgradedPushes().then(
          (lowered) => note({ lowered }),
          () => undefined
        );
    };
    ask();
    const again = window.setInterval(ask, ASK_MS);
    return () => {
      gone = true;
      window.clearInterval(again);
    };
  }, [backend, ids, android, visible]);
  return asked;
};

/** Copies what this window saw go wrong, without texts, names or addresses. */
export function Diagnostics() {
  const asked = useAsked();
  const copying = useAct();
  const [copied, setCopied] = useTimeoutToggle();
  const copy = async () => {
    const { stalls, lowered } = asked.current;
    const report = {
      ...diagnosticsReport(lowered),
      mediaCache: { full: getMediaCacheStats('full'), thumbnail: getMediaCacheStats('thumbnail') },
      objectUrls: objectUrlStats(),
      stalls: stallsReport(stalls),
    };
    if (!(await copyText(JSON.stringify(report, null, 2)))) {
      throw new Error('It could not be copied.');
    }
    setCopied();
  };
  return (
    <Row
      s="diagnostics"
      note="Without messages, names or addresses."
      under={copying.problem && <Problem>{copying.problem}</Problem>}
    >
      <Act label="Copy the diagnostics" busy={copying.busy} onClick={() => copying.run(copy)}>
        {copied ? 'Copied' : 'Copy'}
      </Act>
    </Row>
  );
}
