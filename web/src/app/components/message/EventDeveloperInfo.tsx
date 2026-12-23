import React, { useCallback } from 'react';
import { Box, Text } from 'folds';
import { copyToClipboard } from '../../utils/dom';
import { useTimeoutToggle } from '../../hooks/useTimeoutToggle';
import { usePushNotice } from '../../hooks/useNotice';
import * as customHtmlCss from '../../styles/CustomHtml.css';

const shortenEventId = (eventId: string): string =>
  eventId.length > 24 ? `${eventId.slice(0, 14)}…${eventId.slice(-6)}` : eventId;

type EventDeveloperInfoProps = {
  eventId?: string;
  eventType?: string;
  stateKey?: string;
};

/**
 * Muted footer line for timeline events that have no body of their own, so the
 * raw event stays reachable once we describe it in plain words. The event id is
 * only passed in when the "Developer Tools" setting is on. Click copies the full
 * id; the title carries type, state key and id in full.
 */
export function EventDeveloperInfo({ eventId, eventType, stateKey }: EventDeveloperInfoProps) {
  const [copied, setCopied] = useTimeoutToggle();
  const pushNotice = usePushNotice();

  const handleCopy = useCallback(() => {
    if (!eventId) return;
    copyToClipboard(eventId).then((done) => {
      if (done) setCopied();
      else pushNotice('Could not copy the ID of the event.', 'error');
    });
  }, [eventId, setCopied, pushNotice]);

  if (!eventId && !eventType) return null;

  const title = [
    eventType,
    stateKey ? `state key: ${stateKey}` : undefined,
    eventId,
    eventId ? 'Click to copy event ID' : undefined,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <Box alignItems="Center">
      <Text
        as="button"
        size="T200"
        priority="400"
        truncate
        title={title}
        disabled={!eventId}
        onClick={handleCopy}
        style={{ cursor: eventId ? 'pointer' : 'default', textAlign: 'left' }}
      >
        {eventType && <code className={customHtmlCss.Code}>{eventType}</code>}
        {eventType && eventId ? ' ' : null}
        {eventId ? shortenEventId(eventId) : null}
        {copied ? ' — copied' : null}
      </Text>
    </Box>
  );
}
