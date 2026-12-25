import React from 'react';
import { fxTwitterAskerNote } from '../../../components/url-preview/twitterUrl';
import { useSetting } from '../../../state/preferences';
import { commandShortcuts } from '../../../utils/modKey';
import type { PageProps } from '../SettingsPlace';
import { WhyLocked } from '../Kept';
import { Segments } from '../controls';
import { useFollow } from '../links';
import { LinkRow, Row, Section, Toggle } from '../rows';

export function MessagesPage({ who, accounts }: PageProps) {
  const [newLine, setNewLine] = useSetting('enterForNewline');
  const [markdown, setMarkdown] = useSetting('markdown');
  const [joins, setJoins] = useSetting('showMembership');
  const [profiles, setProfiles] = useSetting('showProfileChanges');
  const [deleted, setDeleted] = useSetting('showDeleted');
  const [previews, setPreviews] = useSetting('linkPreviews');
  const [askLinks, setAskLinks] = useSetting('askBeforeLinks');
  const encrypted = useSetting('encryptedPreviews', who.account)[0];
  const follow = useFollow();
  const several = accounts.length > 1;
  const inEncrypted = encrypted ? 'On' : 'Off';
  const send = commandShortcuts() ? 'Command' : 'Ctrl';

  return (
    <>
      <Section title="Writing">
        <Row s="enterKey" below note={newLine ? `${send} and Enter sends.` : undefined}>
          <Segments
            label="Enter key"
            value={newLine ? 'newline' : 'send'}
            options={[
              { value: 'send', label: 'Sends' },
              { value: 'newline', label: 'Starts a new line' },
            ]}
            onChange={(does) => setNewLine(does === 'newline')}
          />
        </Row>
        <Toggle s="markdown" value={markdown} onChange={setMarkdown} />
      </Section>

      <Section title="Shown in chats">
        <Toggle s="joins" value={joins} onChange={setJoins} />
        <Toggle s="profileChanges" value={profiles} onChange={setProfiles} />
        <Toggle s="deleted" value={deleted} onChange={setDeleted} />
      </Section>

      <Section title="Links">
        <Toggle
          s="previews"
          value={previews}
          onChange={setPreviews}
          note={fxTwitterAskerNote() ?? undefined}
        />
        {previews && (
          <LinkRow
            title="In encrypted rooms"
            note="Your homeserver sees the links it previews."
            shown={several ? undefined : inEncrypted}
            onClick={() =>
              follow({ page: 'privacy', account: who.account, at: 'encryptedPreviews' }, 'previews')
            }
          />
        )}
        <Toggle
          s="askLinks"
          value={askLinks}
          onChange={setAskLinks}
          under={<WhyLocked name="askBeforeLinks" />}
        />
      </Section>
    </>
  );
}
