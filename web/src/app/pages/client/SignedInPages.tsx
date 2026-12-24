// What somebody signed in sees: the client around the pages, and the pages.
// A part of its own, which the sign-in page does without: only
// `pages/signedIn.ts` may import it.
import React, { ReactNode } from 'react';
import { Outlet } from 'react-router-dom';
import { ClientBindAtoms, ClientLayout, ClientRoot } from '.';
import { Home } from './home';
import { ClientCapabilities } from './ClientCapabilities';
import { ClientNonUIFeatures } from './ClientNonUIFeatures';
import { CallEmbedProvider, CallFrame } from '../../components/CallEmbedProvider';
import { CallStatusRenderer } from '../CallStatusRenderer';
import { IncomingCalls } from '../../features/call/IncomingCalls';
import { CreateBox } from '../../features/create';
import { SettingsLayer } from '../../features/preferences/SettingsLayer';
import { PersonCardRenderer } from '../../features/person-card';
import { OutboxManager } from '../../features/outbox';
import { RestoreMovedTexts } from '../../features/room/message/RestoreMovedTexts';
import { OwnPresence } from '../../features/presence/OwnPresence';
import { RoomInFront } from '../../features/presence/RoomInFront';
import { ShareTargetManager } from '../../features/share/ShareTargetManager';
import { SearchModalRenderer } from '../../features/search';
import { SignInVerification } from '../../features/recovery/SignInVerification';
import { OldSearchIndex } from '../../features/message-search/OldSearchIndex';
import { ConnectionStateBinder } from '../../state/hooks/connectionState';
import { RouteSpaceProvider, Space } from './space';
import { SidebarNav } from './SidebarNav';
import { PageRoot } from '../../components/page';
import { MobileFriendlyPageNav, MobileFriendlyClientNav } from '../MobileFriendly';
import { ClientInitStorageAtom } from './ClientInitStorageAtom';
import { AuthRouteThemeManager } from '../ThemeManager';
import { ClientRoomsNotificationPreferences } from './ClientRoomsNotificationPreferences';
import { AddAccount } from '../auth/AddAccount';
import { MediaAutoLoadPrompt } from '../../features/media-auto-load/MediaAutoLoadPrompt';
import { SyncJoinPrompt } from '../../features/sync-across-devices/SyncJoinPrompt';
import { FeatureErrorBoundary, PanelErrorBoundary } from '../../components/error-boundary';

export { Invites, Notifications } from './inbox';
export { ExploreRooms } from '../../features/explore-rooms';
export { SpacePage } from '../../features/space-rooms';
export { NewChat } from '../../features/new-chat';
export { StartPage } from '../../features/start-page';
export { Room } from '../../features/room';

/** The client around the page the address names. */
export function SignedInClient() {
  return (
    <AuthRouteThemeManager>
      <ClientRoot>
        <ClientInitStorageAtom>
          <ClientBindAtoms>
            <ClientRoomsNotificationPreferences>
              <ClientCapabilities>
                <ConnectionStateBinder />
                <CallEmbedProvider>
                  <ClientLayout
                    nav={
                      <MobileFriendlyClientNav>
                        <PanelErrorBoundary label="Sidebar" variant="icon">
                          <SidebarNav />
                        </PanelErrorBoundary>
                      </MobileFriendlyClientNav>
                    }
                    over={<SettingsLayer />}
                    call={<CallFrame />}
                  >
                    <PanelErrorBoundary label="This page">
                      <Outlet />
                    </PanelErrorBoundary>
                  </ClientLayout>
                  <FeatureErrorBoundary label="Call status">
                    <CallStatusRenderer />
                  </FeatureErrorBoundary>
                  <FeatureErrorBoundary label="Incoming calls">
                    <IncomingCalls />
                  </FeatureErrorBoundary>
                </CallEmbedProvider>
                {/* Each client feature gets its own boundary, so one that
                    crashes can't take the rest of the client down with it. */}
                <FeatureErrorBoundary label="Notifications">
                  <ClientNonUIFeatures />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Sign-in verification">
                  <SignInVerification />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Search index">
                  <OldSearchIndex />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Message sending">
                  <OutboxManager />
                  <RestoreMovedTexts />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Presence">
                  <OwnPresence />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Other devices' notifications">
                  <RoomInFront />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Search">
                  <SearchModalRenderer />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Sharing">
                  <ShareTargetManager />
                </FeatureErrorBoundary>
                {/* Client-level, not per-room: the media auto-load
                    question has to be asked before the first room is
                    opened, and it is not about any one room. */}
                <FeatureErrorBoundary label="Media auto-load prompt">
                  <MediaAutoLoadPrompt />
                </FeatureErrorBoundary>
                {/* Same chain: yields while the question above is up, and
                    the encrypted link-preview prompt yields to it. */}
                <FeatureErrorBoundary label="Sync prompt">
                  <SyncJoinPrompt />
                </FeatureErrorBoundary>
                <FeatureErrorBoundary label="Creating a room or space">
                  <CreateBox />
                </FeatureErrorBoundary>
                <PersonCardRenderer />
              </ClientCapabilities>
            </ClientRoomsNotificationPreferences>
          </ClientBindAtoms>
        </ClientInitStorageAtom>
      </ClientRoot>
      <AddAccount />
    </AuthRouteThemeManager>
  );
}

function PageBeside({ list }: { list: ReactNode }) {
  return (
    <PageRoot nav={<MobileFriendlyPageNav>{list}</MobileFriendlyPageNav>}>
      <Outlet />
    </PageRoot>
  );
}

/** A page with the Home list beside it. */
export function HomePages() {
  return <PageBeside list={<Home />} />;
}

/** A page of a space, with the space's list beside it. */
export function SpacePages() {
  return (
    <RouteSpaceProvider>
      <PageBeside list={<Space />} />
    </RouteSpaceProvider>
  );
}
