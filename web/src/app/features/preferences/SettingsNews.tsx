import React, { useEffect } from 'react';
import { useAtom } from 'jotai';
import { useSettingsSet } from '../../state/preferences';
import { settingsDifferToldAtom } from '../../state/settingsDifferTold';
import { nameOf } from '../../pages/client/sidebar/AccountRail';
import { NoticeToastBar } from '../room/NoticeToasts';
import { useSettingsAccounts } from './useSettingsAccounts';
import { useOpenSettings, useSettingsAddress } from './useSettingsPlace';
import * as css from './rows.css';
import { nameInWords } from '../../utils/nameInWords';

/**
 * What the user is told once, wherever they are, of the settings that follow
 * their accounts: that this device goes by its own, or that an account signed
 * in has others. In the settings themselves it stands on the pages.
 */
export function SettingsNews() {
  const { state, keptIn, others, follow, sawOther } = useSettingsSet('you');
  const accounts = useSettingsAccounts();
  const openSettings = useOpenSettings();
  const open = useSettingsAddress() !== undefined;
  const [told, setTold] = useAtom(settingsDifferToldAtom);
  useEffect(() => {
    // Should it come to differ again, that is news again.
    if (told && (state === 'together' || state === 'apart')) setTold(false);
  }, [told, state, setTold]);

  const holder = accounts.find((one) => one.account === keptIn);
  const other = accounts.find((one) =>
    others.some(({ account, seen }) => !seen && account === one.account)
  );
  let news: { message: string; action: { label: string; onClick: () => void }; end: () => void };
  if (state === 'undecided' && !told) {
    const end = () => setTold(true);
    news = {
      message: 'This device has different settings from your other devices.',
      action: {
        label: 'Review',
        onClick: () => {
          end();
          openSettings({ page: 'app', at: 'sync' });
        },
      },
      end,
    };
  } else if (other && holder) {
    news = {
      message: `Use ${nameInWords(
        nameOf(other)
      )}’s shared preferences on this device instead of ${nameInWords(nameOf(holder))}’s?`,
      action: { label: 'Switch', onClick: () => follow(other.account) },
      end: () => sawOther(other.account),
    };
  } else return null;

  if (open) return null;
  return (
    <div className={css.News} role="status">
      <NoticeToastBar
        notice={{ id: 'settings', message: news.message, status: 'info' }}
        action={news.action}
        onDismiss={news.end}
      />
    </div>
  );
}
