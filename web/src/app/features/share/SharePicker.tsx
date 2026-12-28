import React, { ReactNode, useMemo, useState } from 'react';
import { Avatar, Box, color, config, Icon, Icons, Spinner, Text, toRem } from 'folds';
import { Search, SearchContent } from '../search';
import { FullScreenView } from '../../components/FullScreenView';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { PendingShare } from './stageShare';
import { FilePreviewTile } from '../../components/file-preview/FilePreviewTile';
import { AccountProvider, useAccount, useSignIn, useStreamItems } from '../../../backend/hooks';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { accountOpening, loggedInAccounts } from '../../state/backend';
import { MediaClientProvider, useMediaClient } from '../../hooks/useMediaClient';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { AccountPicture, nameOf, OtherAccount } from '../../pages/client/sidebar/AccountRail';
import { nameInWords } from '../../utils/nameInWords';

/** Where a pick of the share goes: an account, by its sign-in. */
export type ShareTarget = { account: string; signIn?: string; name: string };

/** How many files are shown as tiles; the rest are counted. */
const TILES = 8;

function SharePreview({ share }: { share: PendingShare }) {
  const { files, text } = share;
  const headIcon = files.length > 0 ? Icons.File : Icons.Link;
  const summary =
    files.length > 0
      ? `Share ${files.length} ${files.length > 1 ? 'files' : 'file'}`
      : 'Share text';
  const shown = files.slice(0, files.length > TILES ? TILES - 1 : TILES);
  const more = files.length - shown.length;

  return (
    <Box direction="Column" gap="200" style={{ padding: config.space.S400 }}>
      <Box alignItems="Center" gap="200">
        <Icon size="100" src={headIcon} />
        <Text size="L400">{summary}</Text>
      </Box>
      {files.length > 0 && (
        <Box gap="200" wrap="Wrap" data-testid="share-preview-files">
          {shown.map((file, index) => (
            // The same file may be shared twice: its place is its identity.
            // eslint-disable-next-line react/no-array-index-key
            <FilePreviewTile key={index} file={file} />
          ))}
          {more > 0 && (
            <Box
              alignItems="Center"
              justifyContent="Center"
              style={{
                width: toRem(72),
                height: toRem(72),
                borderRadius: config.radii.R300,
                backgroundColor: color.SurfaceVariant.Container,
                color: color.SurfaceVariant.OnContainer,
              }}
            >
              <Text size="H5">+{more}</Text>
            </Box>
          )}
        </Box>
      )}
      {text && (
        <Text size="T200" priority="300" truncate>
          {text}
        </Text>
      )}
    </Box>
  );
}

/** Whether a share can be placed in this account now, else why not. */
const accountState = (summary: AccountSummary): { usable: boolean; why?: string } => {
  const opening = accountOpening(summary);
  if (opening === 'sessionEnded') return { usable: false, why: 'is signed out' };
  if (opening === 'signingOut') return { usable: false, why: 'is signing out' };
  if (opening === 'clearUnfinished') return { usable: false, why: 'needs attention' };
  if (opening === 'waiting') return { usable: false, why: 'is not ready yet' };
  // Its pictures and rooms are shown through its own media client.
  if (!summary.homeserver || !summary.slot) return { usable: false, why: 'is not ready yet' };
  return { usable: true };
};

type ShareAccountsProps = {
  accounts: AccountSummary[];
  open: string;
  chosen: string;
  onChoose: (account: string) => void;
  disabled: boolean;
};

/**
 * The accounts a share can go to, the one it goes to chosen: as the "+"
 * drawer of a phone's rail shows them. One that is signed out or not ready
 * is shown so, and says why when tapped.
 */
function ShareAccounts({ accounts, open, chosen, onChoose, disabled }: ShareAccountsProps) {
  const [told, setTold] = useState<string>();
  const toldSummary = accounts.find((summary) => summary.account === told);
  const toldWhy = toldSummary && accountState(toldSummary).why;
  const chosenSummary = accounts.find((summary) => summary.account === chosen);
  const label =
    toldSummary && toldWhy
      ? `${nameInWords(nameOf(toldSummary))} ${toldWhy}`
      : `Share as ${chosenSummary ? nameOf(chosenSummary) : ''}`;

  return (
    <Box
      direction="Column"
      gap="200"
      style={{ padding: `${config.space.S300} ${config.space.S400} 0` }}
      data-testid="share-accounts"
    >
      <Text size="L400" data-testid="share-account-label" aria-live="polite">
        {label}
      </Text>
      <Box gap="300" wrap="Wrap" role="radiogroup" aria-label="Account">
        {accounts.map((summary) => {
          const { account } = summary;
          const { usable, why } = accountState(summary);
          const checked = account === chosen;
          const name = nameOf(summary);
          const picture =
            account === open ? (
              <AccountPicture summary={summary} />
            ) : (
              <OtherAccount summary={summary}>
                <AccountPicture summary={summary} own={false} />
              </OtherAccount>
            );
          return (
            <button
              key={account}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-disabled={!usable || disabled}
              aria-label={usable ? name : `${name}, ${why?.replace(/^is /, '')}`}
              data-testid="share-account"
              data-account={account}
              data-usable={usable}
              onClick={() => {
                if (disabled) return;
                if (!usable) {
                  setTold(account);
                  return;
                }
                setTold(undefined);
                onChoose(account);
              }}
              style={{
                position: 'relative',
                flexShrink: 0,
                width: toRem(44),
                height: toRem(44),
                padding: 0,
                border: 'none',
                borderRadius: config.radii.R400,
                background: 'none',
                cursor: usable && !disabled ? 'pointer' : 'default',
                outline: checked
                  ? `${config.borderWidth.B600} solid ${color.Primary.Main}`
                  : 'none',
                outlineOffset: toRem(2),
              }}
            >
              <Avatar
                radii="400"
                style={{
                  position: 'relative',
                  width: '100%',
                  height: '100%',
                  overflow: 'hidden',
                  opacity: checked ? 1 : 0.6,
                  filter: usable ? undefined : 'grayscale(1)',
                }}
              >
                {picture}
              </Avatar>
              {!usable && (
                <Box
                  alignItems="Center"
                  justifyContent="Center"
                  aria-hidden
                  style={{
                    position: 'absolute',
                    right: toRem(-4),
                    bottom: toRem(-4),
                    width: toRem(18),
                    height: toRem(18),
                    borderRadius: '50%',
                    backgroundColor: color.Surface.Container,
                    color: color.Warning.Main,
                    boxShadow: `0 0 0 ${toRem(2)} ${color.Surface.Container}`,
                  }}
                >
                  <Icon size="50" src={Icons.Warning} filled />
                </Box>
              )}
            </button>
          );
        })}
      </Box>
    </Box>
  );
}

/**
 * Binds the room list to the chosen account: its rooms, its pictures through
 * its own media client. The same elements for every account, so the search
 * typed so far stays when another account is chosen.
 */
function AccountScope({ summary, children }: { summary?: AccountSummary; children: ReactNode }) {
  const openAccount = useAccount();
  const openSignIn = useSignIn();
  const openClient = useMediaClient();
  const foreign = summary && summary.account !== openAccount ? summary : undefined;
  const homeserver = foreign?.homeserver;
  const slot = foreign?.slot;
  const account = foreign?.account;
  const signIn = foreign ? foreign.signIn : openSignIn;
  const mediaClient = useMemo(
    () =>
      account && homeserver && slot
        ? makeMediaClient(homeserver, account, slot, signIn)
        : openClient,
    [account, homeserver, slot, signIn, openClient]
  );
  return (
    <MediaClientProvider value={mediaClient}>
      <AccountProvider account={account ?? openAccount} signIn={signIn}>
        {children}
      </AccountProvider>
    </MediaClientProvider>
  );
}

const SHARE_PLACEHOLDER = 'Share to room or DM…';

type SharePickerProps = {
  share: PendingShare;
  requestClose: () => void;
  onSelectRoom: (roomId: string, isSpace: boolean, target: ShareTarget) => void;
  /** The account chosen on the screen; the open one until another is. */
  chosen?: string;
  onChoose?: (account: string) => void;
  /** The name of the account a pick is being opened in, meanwhile. */
  placing?: string;
  /** Why the last pick could not be placed. */
  error?: string;
};

/**
 * Destination picker for a received share.
 *
 * With two or more accounts signed in it starts with their pictures, the
 * open one chosen: choosing another lists its rooms and DMs, and searches
 * them. Desktop & tablet keep the compact centered quick-search modal. On
 * the mobile viewport it presents like the settings surfaces: an
 * edge-to-edge full-screen view with a page header, dismissed by the close
 * button or the Android hardware back button.
 */
export function SharePicker({
  share,
  requestClose,
  onSelectRoom,
  chosen,
  onChoose,
  placing,
  error,
}: SharePickerProps) {
  const asPage = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile);
  const open = useAccount();
  const openSignIn = useSignIn();
  const openClient = useMediaClient();
  const streamed = useStreamItems('accounts', {}, undefined);
  const accounts = useMemo(() => loggedInAccounts(streamed), [streamed]);
  const busy = placing !== undefined;

  // The chosen account while it can take the share, else the open one.
  const chosenSummary = accounts.find(
    (summary) => summary.account === chosen && accountState(summary).usable
  );
  const shownAccount = chosenSummary?.account ?? open;
  const scope = chosenSummary && chosenSummary.account !== open ? chosenSummary : undefined;

  // Hardware back closes the picker (self-gated to the mobile/touch history
  // media query, same semantics as the settings surfaces). Not while a pick
  // is being opened in another account: the picker is then on its way out.
  useModalHistoryClose('share-picker', requestClose, !busy);

  const handleSelect = (roomId: string, isSpace: boolean) => {
    if (busy) return;
    const target: ShareTarget = scope
      ? { account: scope.account, signIn: scope.signIn, name: nameOf(scope) }
      : {
          account: open,
          signIn: openSignIn,
          name: nameOf(
            accounts.find((summary) => summary.account === open) ??
              ({
                account: open,
              } as AccountSummary)
          ),
        };
    onSelectRoom(roomId, isSpace, target);
  };

  // Drawn within the chosen account's scope (`AccountScope`), and bound to
  // the open one all the same: what it shows does not change with the choice,
  // so no picture in it is fetched again through another account.
  const headerContent = (
    <>
      {accounts.length > 1 && (
        <ShareAccounts
          accounts={accounts}
          open={open}
          chosen={shownAccount}
          onChoose={onChoose ?? (() => undefined)}
          disabled={busy}
        />
      )}
      {error && (
        <Box style={{ padding: `${config.space.S200} ${config.space.S400} 0` }}>
          <Text
            size="T200"
            role="alert"
            style={{ color: color.Critical.Main }}
            data-testid="share-error"
          >
            {error}
          </Text>
        </Box>
      )}
      <SharePreview share={share} />
    </>
  );
  const header = (
    <MediaClientProvider value={openClient}>
      <AccountProvider account={open} signIn={openSignIn}>
        {headerContent}
      </AccountProvider>
    </MediaClientProvider>
  );

  const busyCover = busy && (
    <Box
      role="status"
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="300"
      data-testid="share-placing"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 1,
        backgroundColor: color.Surface.Container,
        opacity: 0.92,
      }}
    >
      <Spinner size="400" variant="Secondary" />
      <Text size="T300">Opening {placing}…</Text>
    </Box>
  );

  const content = (
    <AccountScope summary={scope}>
      <SearchContent
        requestClose={requestClose}
        onSelectRoom={handleSelect}
        placeholder={SHARE_PLACEHOLDER}
        header={header}
      />
    </AccountScope>
  );

  if (!asPage) {
    return (
      <AccountScope summary={scope}>
        <Search
          requestClose={requestClose}
          onSelectRoom={handleSelect}
          placeholder={SHARE_PLACEHOLDER}
          header={
            <div style={{ position: 'relative' }}>
              {header}
              {busyCover}
            </div>
          }
          maxHeight={accounts.length > 1 ? 600 : 400}
          history={!busy}
        />
      </AccountScope>
    );
  }

  return (
    <FullScreenView
      title="Share"
      scope="share-picker"
      requestClose={requestClose}
      manageHistory={false}
      boxed="400"
    >
      <Box direction="Column" grow="Yes" style={{ position: 'relative', minHeight: 0 }}>
        {content}
        {busyCover}
      </Box>
    </FullScreenView>
  );
}
