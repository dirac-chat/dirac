import React from 'react';
import { Button, Icon, Icons, MenuItem, Spinner, Text } from 'folds';
import { PowerIcon } from '../../components/power';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { powerTagIconSrc } from '../../utils/powerTagIcon';
import type { MemberPowerTag } from '../../../types/matrix/room';
import { CardMenu } from './CardMenu';
import * as css from './card.css';

/** What a room calls one of its levels, with its color and symbol. */
export type RoleChoice = { level: number; tag: MemberPowerTag };

function RoleMark({ tag }: { tag: MemberPowerTag }) {
  const mediaUrl = useMediaUrl();
  const icon = powerTagIconSrc(mediaUrl, tag.icon);
  return (
    <>
      <span
        className={css.RoleDot}
        style={{ backgroundColor: tag.color ?? 'currentColor' }}
        aria-hidden
      />
      {icon && <PowerIcon size="50" iconSrc={icon} />}
    </>
  );
}

/** A person's role in the room; a menu for who may change it. */
export function RoleLine({
  roomName,
  tag,
  level,
  choices,
  busy,
  onChoose,
}: {
  roomName: string;
  tag: MemberPowerTag;
  level: number;
  /** The roles that can be given; empty for who may not. */
  choices: RoleChoice[];
  busy: boolean;
  onChoose: (choice: RoleChoice) => void;
}) {
  return (
    <div className={css.Line}>
      <Text size="T300" className={css.LineLabel}>
        Role in {roomName}
      </Text>
      {choices.length === 0 ? (
        <span className={css.Role}>
          <RoleMark tag={tag} />
          <Text as="span" size="T300" truncate>
            {tag.name}
          </Text>
        </span>
      ) : (
        <span className={css.Role}>
          <CardMenu
            label="Role"
            minWidth={180}
            button={(open, toggle) => (
              <Button
                type="button"
                size="300"
                radii="400"
                variant="Secondary"
                fill="Soft"
                className={css.RoleButton}
                aria-label={`Role: ${tag.name}`}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-busy={busy || undefined}
                before={
                  busy ? (
                    <Spinner size="50" variant="Secondary" fill="Soft" />
                  ) : (
                    <RoleMark tag={tag} />
                  )
                }
                after={<Icon size="50" src={Icons.ChevronBottom} />}
                onClick={busy ? undefined : toggle}
              >
                <Text size="T300" truncate>
                  {tag.name}
                </Text>
              </Button>
            )}
          >
            {(close) => (
              <div className={css.MenuGroup}>
                {choices.map((choice) => (
                  <MenuItem
                    key={choice.level}
                    type="button"
                    role="menuitemradio"
                    aria-checked={choice.level === level}
                    size="300"
                    radii="300"
                    variant="Surface"
                    before={<RoleMark tag={choice.tag} />}
                    after={
                      choice.level === level ? <Icon size="100" src={Icons.Check} /> : undefined
                    }
                    onClick={() => {
                      close();
                      if (choice.level !== level) onChoose(choice);
                    }}
                  >
                    <Text as="span" size="T300" truncate style={{ flexGrow: 1 }}>
                      {choice.tag.name}
                    </Text>
                  </MenuItem>
                ))}
              </div>
            )}
          </CardMenu>
        </span>
      )}
    </div>
  );
}
