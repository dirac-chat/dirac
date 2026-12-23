import React, { useSyncExternalStore } from 'react';
import {
  encUrlPreviewSnapshot,
  parseEncUrlPreview,
  subscribeEncUrlPreview,
} from '../../../state/encUrlPreview';
import { isMacOS } from '../../../utils/user-agent';
import type { PageProps } from '../SettingsPlace';
import { Segments } from '../controls';
import { useFollow } from '../links';
import { LinkRow, Row, Section, Toggle } from '../rows';
import { useSetting } from '../store';

/** Whether links in the account's encrypted rooms are previewed. */
const useEncryptedPreviews = (account: string): boolean =>
  parseEncUrlPreview(
    useSyncExternalStore(subscribeEncUrlPreview, () => encUrlPreviewSnapshot(account))
  ).show;

export function MessagesPage({ who, accounts }: PageProps) {
  const [enter, setEnter] = useSetting('enterKey');
  const [markdown, setMarkdown] = useSetting('markdown');
  const [joins, setJoins] = useSetting('showMembership');
  const [profiles, setProfiles] = useSetting('showProfileChanges');
  const [deleted, setDeleted] = useSetting('showDeleted');
  const [previews, setPreviews] = useSetting('linkPreviews');
  const [askLinks, setAskLinks] = useSetting('askBeforeLinks');
  const encrypted = useEncryptedPreviews(who.account);
  const follow = useFollow();
  const several = accounts.length > 1;
  const inEncrypted = encrypted ? 'On' : 'Off';
  const send = isMacOS() ? 'Command' : 'Ctrl';

  return (
    <>
      <Section title="Writing">
        <Row
          s="enterKey"
          below
          note={
            enter === 'newline' ? `${send} and Enter sends.` : 'Shift and Enter starts a new line.'
          }
        >
          <Segments
            label="Enter key"
            value={enter}
            options={[
              { value: 'send', label: 'Sends' },
              { value: 'newline', label: 'Starts a new line' },
            ]}
            onChange={setEnter}
          />
        </Row>
        <Toggle s="markdown" value={markdown} onChange={setMarkdown} />
      </Section>

      <Section title="Shown in chats" note="Between the messages.">
        <Toggle s="joins" value={joins} onChange={setJoins} />
        <Toggle s="profileChanges" value={profiles} onChange={setProfiles} />
        <Toggle s="deleted" value={deleted} onChange={setDeleted} />
      </Section>

      <Section title="Links">
        <Toggle s="previews" value={previews} onChange={setPreviews} />
        {previews && (
          <LinkRow
            title="In encrypted rooms"
            note={
              several
                ? 'Each account decides, because its homeserver then learns the link'
                : 'Your homeserver then learns the link'
            }
            shown={several ? undefined : inEncrypted}
            onClick={() =>
              follow({ page: 'privacy', account: who.account, at: 'encryptedPreviews' }, 'previews')
            }
          />
        )}
        <Toggle s="askLinks" value={askLinks} onChange={setAskLinks} />
      </Section>
    </>
  );
}
