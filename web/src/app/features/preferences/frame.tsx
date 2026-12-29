import React, { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { NavItem } from '../../components/nav';
import { Page, PageHeader } from '../../components/page';
import { PopOut } from '../../components/popout';
import { nameOf } from '../../pages/client/sidebar/AccountRail';
import { stopPropagation } from '../../utils/keyboard';
import { RadioGroup, radioTab } from './controls';
import { AccountFace } from './faces';
import * as rows from './rows.css';
import * as css from './frame.css';
import { RunsOn } from '../../styles/RunsOn.css';

export function MenuEntry({
  icon,
  name,
  selected = false,
  tone,
  onClick,
}: {
  icon: IconSrc;
  name: string;
  selected?: boolean;
  /** For what is done with a press, not opened. */
  tone?: 'Critical';
  onClick: () => void;
}) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return (
    <NavItem
      as="button"
      type="button"
      variant="Background"
      radii="400"
      className={css.Item}
      aria-selected={selected}
      aria-current={selected ? 'page' : undefined}
      onClick={onClick}
    >
      <span className={css.ItemInner} style={tone && { color: color[tone].Main }} data-tone={tone}>
        <Icon className={css.ItemIcon} src={icon} size="100" filled={selected} />
        <Text
          as="span"
          size={phone ? 'T400' : 'T300'}
          truncate
          style={{ fontWeight: selected ? config.fontWeight.W600 : config.fontWeight.W500 }}
        >
          {name}
        </Text>
        {phone && !tone && <Icon className={css.ItemChevron} src={Icons.ChevronRight} size="50" />}
      </span>
    </NavItem>
  );
}

export function MenuHeading({ first, children }: { first?: boolean; children: ReactNode }) {
  return (
    <Text as="h2" size="L400" className={css.MenuHead} data-first={first}>
      {children}
    </Text>
  );
}

/** Every account's picture in a row: one press moves the page to that account. */
export function AccountRow({
  accounts,
  value,
  onChange,
}: {
  accounts: AccountSummary[];
  value: AccountSummary;
  onChange: (account: string) => void;
}) {
  return (
    <>
      <RadioGroup label="Settings of" className={css.Accounts}>
        {accounts.map((one) => (
          <button
            key={one.account}
            type="button"
            role="radio"
            className={css.AccountButton}
            aria-checked={one.account === value.account}
            tabIndex={radioTab(one.account === value.account)}
            aria-label={`${nameOf(one)}, ${one.account}`}
            title={`${nameOf(one)}\n${one.account}`}
            onClick={() => onChange(one.account)}
          >
            <AccountFace who={one} size={38} round={9} />
          </button>
        ))}
      </RadioGroup>
      <div className={css.AccountName}>
        <Text size="T300" truncate style={{ fontWeight: config.fontWeight.W600 }}>
          {nameOf(value)}
        </Text>
        <Text size="T200" priority="300" truncate>
          {value.account}
        </Text>
      </div>
    </>
  );
}

/** At the page's top: whose it is, and the way to another account's. */
export function WhoseAccount({
  accounts,
  value,
  onChange,
}: {
  accounts: AccountSummary[];
  value: AccountSummary;
  onChange: (account: string) => void;
}) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  return (
    <>
      <button
        type="button"
        className={css.Whose}
        aria-haspopup="menu"
        aria-expanded={!!cords}
        aria-label={`Settings of ${nameOf(value)}. Change account`}
        onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
      >
        <AccountFace who={value} size={20} round={6} />
        <Text as="span" size="T300" truncate>
          {nameOf(value)}
        </Text>
        <Icon src={Icons.ChevronBottom} size="50" />
      </button>
      <PopOut
        anchor={cords}
        offset={6}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            }}
          >
            <Menu role="menu" aria-label="Settings of" style={{ minWidth: toRem(250) }}>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {accounts.map((one) => (
                  <MenuItem
                    key={one.account}
                    variant="Surface"
                    radii="300"
                    role="menuitemradio"
                    aria-checked={one.account === value.account}
                    style={{ height: 'auto', padding: `${toRem(6)} ${toRem(8)}` }}
                    before={<AccountFace who={one} size={32} />}
                    after={
                      one.account === value.account ? (
                        <Icon size="100" src={Icons.Check} />
                      ) : undefined
                    }
                    onClick={() => {
                      close();
                      onChange(one.account);
                    }}
                  >
                    <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
                      <Text as="span" size="T300" truncate>
                        {nameOf(one)}
                      </Text>
                      <Text as="span" size="T200" priority="300" truncate>
                        {one.account}
                      </Text>
                    </Box>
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

export function WhoseAll({ accounts }: { accounts: AccountSummary[] }) {
  return (
    <span className={css.Whose}>
      <span className={css.Stack}>
        {accounts.slice(0, 3).map((one) => (
          <span key={one.account} className={css.Stacked}>
            <AccountFace who={one} size={20} round={6} />
          </span>
        ))}
      </span>
      <Text as="span" size="T300" truncate>
        All accounts
      </Text>
    </span>
  );
}

export function Whose({ face, children }: { face: ReactNode; children: ReactNode }) {
  return (
    <span className={css.Whose}>
      {face}
      <Text as="span" size="T300" truncate>
        {children}
      </Text>
    </span>
  );
}

export function WhoseIcon({ icon, children }: { icon: IconSrc; children: ReactNode }) {
  return (
    <span className={css.Whose} style={{ paddingLeft: toRem(9) }}>
      <Icon src={icon} size="50" />
      <Text as="span" size="T300" truncate>
        {children}
      </Text>
    </span>
  );
}

/** How far down each page was, by its history entry: Back returns to that. */
const scrolledTo = new Map<string, number>();

/** One page of settings: its name, whose it is, the way out, and its sections. */
export function SettingsPage({
  name,
  whose,
  back,
  standsIn = false,
  onMenu,
  onClose,
  children,
}: {
  name: string;
  whose?: ReactNode;
  /** The page whose link led here. */
  back?: { name: string; go: () => void };
  /** It came by itself, in the place of the page of an account that is gone. */
  standsIn?: boolean;
  onMenu: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { key } = useLocation();
  const scroll = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const entry = useRef(key);
  entry.current = key;
  useLayoutEffect(() => {
    const top = scrolledTo.get(entry.current);
    if (top && scroll.current) scroll.current.scrollTop = top;
  }, []);
  // The menu it was chosen from is out of reach under it: a screen reader
  // goes on from the page's name. A window that gets narrow later leaves the
  // focus where it is, as in a field somebody writes in, if it can stay there.
  const opened = useRef(false);
  useEffect(() => {
    const { activeElement: now, body } = document;
    const stays = opened.current && !!now && now !== body && !now.closest('[inert]');
    opened.current = true;
    if (phone && !stays) heading.current?.focus({ preventScroll: true });
  }, [phone]);
  // What had the focus went with the other page, and so did the dialog that
  // would have given it back: that one is over by then.
  useEffect(() => {
    if (!standsIn) return undefined;
    const timer = window.setTimeout(() => {
      if (document.activeElement !== document.body) return;
      heading.current?.focus({ preventScroll: true });
    }, 100);
    return () => window.clearTimeout(timer);
  }, [standsIn]);

  return (
    <Page className={rows.Fill}>
      <PageHeader
        className={phone ? undefined : rows.Top}
        style={phone ? { padding: `0 ${config.space.S300} 0 ${config.space.S100}` } : undefined}
      >
        <div className={css.Header}>
          {phone && (
            <IconButton variant="Surface" fill="None" onClick={onMenu} aria-label="All settings">
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          )}
          <div className={css.PageName}>
            <Text
              as="h1"
              ref={heading}
              tabIndex={-1}
              size={phone ? 'H4' : 'H3'}
              truncate
              style={{ outline: 'none' }}
            >
              {name}
            </Text>
          </div>
          {whose}
          {!phone && (
            <IconButton
              variant="Surface"
              fill="None"
              onClick={onClose}
              aria-label="Close settings"
              title="Close (Esc)"
            >
              <Icon src={Icons.Cross} />
            </IconButton>
          )}
        </div>
      </PageHeader>
      <Box grow="Yes" style={{ minHeight: 0 }}>
        <Scroll
          className={RunsOn}
          ref={scroll}
          hideTrack
          visibility="Hover"
          data-testid="settings-page"
          onScroll={(evt) => {
            if (evt.target === evt.currentTarget) {
              scrolledTo.set(entry.current, evt.currentTarget.scrollTop);
            }
          }}
        >
          <div className={rows.Body}>
            {back && (
              <button type="button" className={css.Back} onClick={back.go}>
                <Icon src={Icons.ChevronLeft} size="50" />
                <Text as="span" size="T300">
                  Back to {back.name}
                </Text>
              </button>
            )}
            {children}
          </div>
        </Scroll>
      </Box>
    </Page>
  );
}
