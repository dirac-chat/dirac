import React, { MouseEventHandler, useState } from 'react';
import {
  Box,
  Button,
  Icon,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Switch,
  Text,
  config,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { useMessageLayoutItems } from '../../../hooks/useMessageLayout';
import { useMessageSpacingItems } from '../../../hooks/useMessageSpacing';
import { useSetting, useSetSetting } from '../../../state/hooks/settings';
import {
  MediaAutoLoadMode,
  MessageLayout,
  MessageSpacing,
  settingsAtom,
} from '../../../state/settings';
import { DownloadSuffixMode } from '../../../utils/downloadName';
import { stopPropagation } from '../../../utils/keyboard';
import { isMeteredSignalAvailable } from '../../../utils/connectivity';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { PopOut } from '../../../components/popout';

function SelectMessageLayout() {
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [messageLayout, setMessageLayout] = useSetting(settingsAtom, 'messageLayout');
  const messageLayoutItems = useMessageLayoutItems();

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (layout: MessageLayout) => {
    setMessageLayout(layout);
    setMenuCords(undefined);
  };

  return (
    <>
      <Button
        size="300"
        variant="Secondary"
        outlined
        fill="Soft"
        radii="300"
        after={<Icon size="300" src={Icons.ChevronBottom} />}
        onClick={handleMenu}
      >
        <Text size="T300">
          {messageLayoutItems.find((i) => i.layout === messageLayout)?.name ?? messageLayout}
        </Text>
      </Button>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {messageLayoutItems.map((item) => (
                  <MenuItem
                    key={item.layout}
                    size="300"
                    variant={messageLayout === item.layout ? 'Primary' : 'Surface'}
                    radii="300"
                    onClick={() => handleSelect(item.layout)}
                  >
                    <Text size="T300">{item.name}</Text>
                  </MenuItem>
                ))}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

function SelectMessageSpacing() {
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [messageSpacing, setMessageSpacing] = useSetting(settingsAtom, 'messageSpacing');
  const messageSpacingItems = useMessageSpacingItems();

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (spacing: MessageSpacing) => {
    setMessageSpacing(spacing);
    setMenuCords(undefined);
  };

  return (
    <>
      <Button
        size="300"
        variant="Secondary"
        outlined
        fill="Soft"
        radii="300"
        after={<Icon size="300" src={Icons.ChevronBottom} />}
        onClick={handleMenu}
      >
        <Text size="T300">
          {messageSpacingItems.find((i) => i.spacing === messageSpacing)?.name ?? messageSpacing}
        </Text>
      </Button>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {messageSpacingItems.map((item) => (
                  <MenuItem
                    key={item.spacing}
                    size="300"
                    variant={messageSpacing === item.spacing ? 'Primary' : 'Surface'}
                    radii="300"
                    onClick={() => handleSelect(item.spacing)}
                  >
                    <Text size="T300">{item.name}</Text>
                  </MenuItem>
                ))}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

function Layout() {
  const [legacyUsernameColor, setLegacyUsernameColor] = useSetting(
    settingsAtom,
    'legacyUsernameColor'
  );
  const [followingConversationAvatarStack, setFollowingConversationAvatarStack] = useSetting(
    settingsAtom,
    'followingConversationAvatarStack'
  );

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Layout</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile title="Message Layout" after={<SelectMessageLayout />} />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile title="Message Spacing" after={<SelectMessageSpacing />} />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Avatar Following Indicator"
          description="Show tiny overlapping reader avatars instead of the following-conversation text."
          after={
            <Switch
              variant="Primary"
              value={followingConversationAvatarStack}
              onChange={setFollowingConversationAvatarStack}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Legacy Username Color"
          after={
            <Switch
              variant="Primary"
              value={legacyUsernameColor}
              onChange={setLegacyUsernameColor}
            />
          }
        />
      </SequenceCard>
    </Box>
  );
}

function Timeline() {
  const [hideMembershipEvents, setHideMembershipEvents] = useSetting(
    settingsAtom,
    'hideMembershipEvents'
  );
  const [hideNickAvatarEvents, setHideNickAvatarEvents] = useSetting(
    settingsAtom,
    'hideNickAvatarEvents'
  );
  const [showHiddenEvents, setShowHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
  const [showRedactedContent, setShowRedactedContent] = useSetting(
    settingsAtom,
    'showRedactedContent'
  );

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Timeline</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Hide Membership Change"
          after={
            <Switch
              variant="Primary"
              value={hideMembershipEvents}
              onChange={setHideMembershipEvents}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Hide Profile Change"
          after={
            <Switch
              variant="Primary"
              value={hideNickAvatarEvents}
              onChange={setHideNickAvatarEvents}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Show Hidden Events"
          after={
            <Switch variant="Primary" value={showHiddenEvents} onChange={setShowHiddenEvents} />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Show Redacted Content"
          after={
            <Switch
              variant="Primary"
              value={showRedactedContent}
              onChange={setShowRedactedContent}
            />
          }
        />
      </SequenceCard>
    </Box>
  );
}

const DOWNLOAD_SUFFIX_ITEMS: { mode: DownloadSuffixMode; name: string }[] = [
  { mode: 'off', name: 'Off' },
  { mode: 'generic', name: 'Generic names only' },
  { mode: 'all', name: 'All files' },
];

function SelectDownloadFilenameSuffix() {
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [suffixMode, setSuffixMode] = useSetting(settingsAtom, 'downloadFilenameSuffix');

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (mode: DownloadSuffixMode) => {
    setSuffixMode(mode);
    setMenuCords(undefined);
  };

  return (
    <>
      <Button
        size="300"
        variant="Secondary"
        outlined
        fill="Soft"
        radii="300"
        after={<Icon size="300" src={Icons.ChevronBottom} />}
        onClick={handleMenu}
      >
        <Text size="T300">
          {DOWNLOAD_SUFFIX_ITEMS.find((i) => i.mode === suffixMode)?.name ?? suffixMode}
        </Text>
      </Button>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {DOWNLOAD_SUFFIX_ITEMS.map((item) => (
                  <MenuItem
                    key={item.mode}
                    size="300"
                    variant={suffixMode === item.mode ? 'Primary' : 'Surface'}
                    radii="300"
                    onClick={() => handleSelect(item.mode)}
                  >
                    <Text size="T300">{item.name}</Text>
                  </MenuItem>
                ))}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

const MEDIA_AUTO_LOAD_ITEMS: { mode: MediaAutoLoadMode; name: string }[] = [
  { mode: 'always', name: 'Always' },
  { mode: 'unmetered', name: 'Wi-Fi only' },
  { mode: 'never', name: 'Never' },
];

function SelectMediaAutoLoad() {
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [mediaAutoLoad, setMediaAutoLoad] = useSetting(settingsAtom, 'mediaAutoLoad');
  const setMediaAutoLoadDecided = useSetSetting(settingsAtom, 'mediaAutoLoadDecided');

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (mode: MediaAutoLoadMode) => {
    setMediaAutoLoad(mode);
    // Choosing here is an explicit choice; suppress the first-run prompt.
    setMediaAutoLoadDecided(true);
    setMenuCords(undefined);
  };

  return (
    <>
      <Button
        size="300"
        variant="Secondary"
        outlined
        fill="Soft"
        radii="300"
        after={<Icon size="300" src={Icons.ChevronBottom} />}
        onClick={handleMenu}
      >
        <Text size="T300">
          {MEDIA_AUTO_LOAD_ITEMS.find((i) => i.mode === mediaAutoLoad)?.name ?? mediaAutoLoad}
        </Text>
      </Button>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {MEDIA_AUTO_LOAD_ITEMS.map((item) => (
                  <MenuItem
                    key={item.mode}
                    size="300"
                    variant={mediaAutoLoad === item.mode ? 'Primary' : 'Surface'}
                    radii="300"
                    onClick={() => handleSelect(item.mode)}
                  >
                    <Text size="T300">{item.name}</Text>
                  </MenuItem>
                ))}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

/**
 * The two-state control kept for platforms without a metered-network signal.
 * A stored `unmetered` there — carried in from a device that had one — shows as
 * auto-load on, which is exactly how the choke point resolves it off Android.
 */
function ToggleMediaAutoLoad() {
  const [mediaAutoLoad, setMediaAutoLoad] = useSetting(settingsAtom, 'mediaAutoLoad');
  const setMediaAutoLoadDecided = useSetSetting(settingsAtom, 'mediaAutoLoadDecided');

  return (
    <Switch
      variant="Primary"
      value={mediaAutoLoad === 'never'}
      onChange={(value) => {
        setMediaAutoLoad(value ? 'never' : 'always');
        // Toggling here is an explicit choice; suppress the first-run prompt.
        setMediaAutoLoadDecided(true);
      }}
    />
  );
}

/**
 * The auto-load control, in the shape the platform can honor.
 *
 * Only the Android shell has a metered-network signal, so it is the only place
 * where "Wi-Fi only" is a real answer and the setting is worth a three-way
 * select. Everywhere else it stays the switch it has always been, down to the
 * inverted "Disable" phrasing people already know.
 */
function MediaAutoLoadTile() {
  if (isMeteredSignalAvailable()) {
    return (
      <SettingTile
        title="Media Auto Load"
        description="When to fetch media without asking: attachments, stickers, preview images/videos and hotlinked images. When it is off they show a View button instead — link preview text still loads. Wi-Fi only holds media back on mobile data, and on any hotspot your phone counts as mobile data. Also available per room from the room menu."
        after={<SelectMediaAutoLoad />}
      />
    );
  }

  return (
    <SettingTile
      title="Disable Media Auto Load"
      description="Never fetch media automatically: attachments, stickers, preview images/videos and hotlinked images show a View button instead — link preview text still loads. Also available per room from the room menu."
      after={<ToggleMediaAutoLoad />}
    />
  );
}

function MediaAndPreviews() {
  const [urlPreview, setUrlPreview] = useSetting(settingsAtom, 'urlPreview');
  const [encUrlPreview, setEncUrlPreview] = useSetting(settingsAtom, 'encUrlPreview');
  const setEncUrlPreviewDecided = useSetSetting(settingsAtom, 'encUrlPreviewDecided');
  const [compactImageAttachmentMessages, setCompactImageAttachmentMessages] = useSetting(
    settingsAtom,
    'compactImageAttachmentMessages'
  );
  const [wrapCompactImageAttachmentMessages, setWrapCompactImageAttachmentMessages] = useSetting(
    settingsAtom,
    'wrapCompactImageAttachmentMessages'
  );
  const [timelineImageThumbnails, setTimelineImageThumbnails] = useSetting(
    settingsAtom,
    'timelineImageThumbnails'
  );
  const [shrinkTimelineImages, setShrinkTimelineImages] = useSetting(
    settingsAtom,
    'shrinkTimelineImages'
  );
  const [hoverSwapTimelineImageFit, setHoverSwapTimelineImageFit] = useSetting(
    settingsAtom,
    'hoverSwapTimelineImageFit'
  );

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Media & Previews</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <MediaAutoLoadTile />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Unique Download Filenames"
          description="Add a short code before the extension (e.g. image-a3f9.png) so downloads never collide. Defaults to all files on Android, where the system file picker otherwise corrupts the extension on a name clash."
          after={<SelectDownloadFilenameSuffix />}
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Url Preview"
          after={<Switch variant="Primary" value={urlPreview} onChange={setUrlPreview} />}
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Url Preview in Encrypted Room"
          after={
            <Switch
              variant="Primary"
              value={encUrlPreview}
              onChange={(value) => {
                setEncUrlPreview(value);
                // Toggling here is an explicit choice; suppress the first-run prompt.
                setEncUrlPreviewDecided(true);
              }}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Compact Consecutive Image Attachments"
          description="Combine nearby image-only messages from the same user into a compact horizontal row."
          after={
            <Switch
              variant="Primary"
              value={compactImageAttachmentMessages}
              onChange={setCompactImageAttachmentMessages}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Wrap Compacted Image Attachments"
          description="Wrap compacted images into new rows instead of using horizontal carousel controls."
          after={
            <Switch
              variant="Primary"
              value={wrapCompactImageAttachmentMessages}
              onChange={setWrapCompactImageAttachmentMessages}
              disabled={!compactImageAttachmentMessages}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Use Thumbnails for Timeline Images"
          description="Prefer thumbnails in the timeline when available; full images are still used in the image viewer."
          after={
            <Switch
              variant="Primary"
              value={timelineImageThumbnails}
              onChange={setTimelineImageThumbnails}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Shrink Images to fit"
          description="Toggle between shrinking or cropping images to fit on the timeline."
          after={
            <Switch
              variant="Primary"
              value={shrinkTimelineImages}
              onChange={setShrinkTimelineImages}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Swap Image Fit on Hover"
          description="Swap between shrink/crop fit mode while hovering timeline images."
          after={
            <Switch
              variant="Primary"
              value={hoverSwapTimelineImageFit}
              onChange={setHoverSwapTimelineImageFit}
            />
          }
        />
      </SequenceCard>
    </Box>
  );
}

function ImageViewer() {
  const [imageViewerThumbnailGallery, setImageViewerThumbnailGallery] = useSetting(
    settingsAtom,
    'imageViewerThumbnailGallery'
  );
  const [imageViewerInfoPanel, setImageViewerInfoPanel] = useSetting(
    settingsAtom,
    'imageViewerInfoPanel'
  );
  const [imageViewerAutoLoadExtraMetadata, setImageViewerAutoLoadExtraMetadata] = useSetting(
    settingsAtom,
    'imageViewerAutoLoadExtraMetadata'
  );

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Image Viewer</Text>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Show Image Viewer Gallery"
          description="Show the bottom image strip in the image viewer by default."
          after={
            <Switch
              variant="Primary"
              value={imageViewerThumbnailGallery}
              onChange={setImageViewerThumbnailGallery}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Show Image Viewer Metadata Panel"
          description="Show image metadata in a side panel in the image viewer by default."
          after={
            <Switch
              variant="Primary"
              value={imageViewerInfoPanel}
              onChange={setImageViewerInfoPanel}
            />
          }
        />
      </SequenceCard>
      <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column">
        <SettingTile
          title="Auto Load Image Viewer Extra Metadata"
          description="Automatically attempt Character Card and Generative metadata extraction in the image viewer."
          after={
            <Switch
              variant="Primary"
              value={imageViewerAutoLoadExtraMetadata}
              onChange={setImageViewerAutoLoadExtraMetadata}
            />
          }
        />
      </SequenceCard>
    </Box>
  );
}

type MessagesProps = {
  requestClose: () => void;
};

export function Messages({ requestClose }: MessagesProps) {
  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Messages
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <Layout />
              <Timeline />
              <MediaAndPreviews />
              <ImageViewer />
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
