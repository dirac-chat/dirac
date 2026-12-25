import React, { type ComponentType } from 'react';
import { FeatureErrorBoundary } from '../../components/error-boundary';
import { AnsweredRing } from '../../features/call/IncomingCalls';
import { CreateBox } from '../../features/create';
import { MediaAutoLoadPrompt } from '../../features/media-auto-load/MediaAutoLoadPrompt';
import { OutboxManager } from '../../features/outbox/OutboxManager';
import { PersonCardRenderer } from '../../features/person-card/PersonCardRenderer';
import { SettingsNews } from '../../features/preferences/SettingsNews';
import { OwnPresence } from '../../features/presence/OwnPresence';
import { RoomInFront } from '../../features/presence/RoomInFront';
import { SignInVerification } from '../../features/recovery/SignInVerification';
import { RestoreMovedTexts } from '../../features/room/message/RestoreMovedTexts';
import { SearchModalRenderer } from '../../features/search/Search';
import { ShareTargetManager } from '../../features/share/ShareTargetManager';
import { SyncJoinPrompt } from '../../features/sync-across-devices/SyncJoinPrompt';
import { PerfSession } from '../../perf/PerfSession';
import { ConnectionStateBinder } from '../../state/hooks/connectionState';
import { usePrefetchLinkPreviews } from '../../state/hooks/usePrefetchLinkPreviews';
import { useUnreadRules } from '../../state/hooks/useUnreadRules';
import { NativeNotifier } from './NativeNotifier';
import { DroppedSendNotice } from './SyncStatus';

function UnreadRules() {
  useUnreadRules();
  return null;
}

function LinkPreviews() {
  usePrefetchLinkPreviews();
  return null;
}

/** By what each is called where one that stopped says so. */
const FEATURES: [label: string, Feature: ComponentType][] = [
  ['Connection', ConnectionStateBinder],
  ['Unread counts', UnreadRules],
  ['Link previews', LinkPreviews],
  ['Sending', OutboxManager],
  ['Sending', RestoreMovedTexts],
  ['Sending', DroppedSendNotice],
  ['Notifications', NativeNotifier],
  ['Notifications', RoomInFront],
  ['Online status updates', OwnPresence],
  ['Calls', AnsweredRing],
  ['Search', SearchModalRenderer],
  ['Profile', PersonCardRenderer],
  ['Create', CreateBox],
  ['Sharing', ShareTargetManager],
  ['Settings', SettingsNews],
  ['Verification', SignInVerification],
  ['Media', MediaAutoLoadPrompt],
  ['Sync', SyncJoinPrompt],
  ['Performance monitoring', PerfSession],
];

/**
 * What the client of the open account does beside its pages, wherever one
 * is in it. One that breaks says so and stays off; the rest goes on.
 */
export function ClientNonUIFeatures() {
  return FEATURES.map(([label, Feature], at) => (
    // eslint-disable-next-line react/no-array-index-key
    <FeatureErrorBoundary key={at} label={label}>
      <Feature />
    </FeatureErrorBoundary>
  ));
}
