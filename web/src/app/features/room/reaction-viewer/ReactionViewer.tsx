import React, { KeyboardEvent, useId, useState } from 'react';
import classNames from 'classnames';
import { Box, Header, Icon, IconButton, Icons, Line, Scroll, Text, as } from 'folds';
import type { EventItem, ReactionGroup } from '../../../../backend/protocol.gen';
import { EmojiPreview } from '../../../components/EmojiPreview';
import { PeopleList } from '../../../components/PeopleList';
import { ViewerHead } from '../../../components/viewerHead.css';
import { Reaction } from '../../../components/message';
import { reactionName } from '../../../components/message/reactionName';
import { reactionKind } from '../../../components/message/reactionText';
import { nameInWords } from '../../../utils/nameInWords';
import { AddToPack } from '../../own-pack';
import { shownReactions } from '../message/reactionOrder';
import { placesOf } from '../steadyOrder';
import * as css from './ReactionViewer.css';

/** Where a key leads in a row of `count` tabs, the way around at its ends. */
const stepTo = (key: string, at: number, count: number): number | undefined => {
  if (key === 'ArrowRight') return (at + 1) % count;
  if (key === 'ArrowLeft') return (at + count - 1) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
};

const titleOf = (group: ReactionGroup | undefined): string => {
  if (!group) return 'No Reactions';
  if (reactionKind(group.key) === 'nothing') return 'Reacted with no text';
  return `Reacted with :${nameInWords(reactionName(group.key, group.shortcode))}:`;
};

export type ReactionViewerProps = {
  roomId: string;
  item: EventItem;
  /** The reaction it opens at. */
  initialKey?: string;
  requestClose: () => void;
};

/** The reactions of a message, and who gave each of them. */
export const ReactionViewer = as<'div', ReactionViewerProps>(
  ({ roomId, item, initialKey, requestClose, className, ...props }, ref) => {
    const id = useId();
    const given = new Map(shownReactions(item.reactions).map((group) => [group.key, group]));

    // They change places in the message as people react, but not under a finger here.
    const [places, setPlaces] = useState<readonly string[]>([]);
    const nextPlaces = placesOf(places, [...given.keys()]);
    if (nextPlaces !== places) setPlaces(nextPlaces);
    const keys = nextPlaces.filter((key) => given.has(key));

    // Without the chosen one the first stands in for it, until it comes back.
    const [chosen, setChosen] = useState(initialKey);
    const shownKey = chosen !== undefined && given.has(chosen) ? chosen : keys[0];
    const shown = shownKey === undefined ? undefined : given.get(shownKey);

    const tabId = (key: string) => `${id}tab-${nextPlaces.indexOf(key)}`;
    const panelId = `${id}panel`;

    const handleKeyDown = (evt: KeyboardEvent<HTMLElement>) => {
      if (evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey || !shown) return;
      const to = stepTo(evt.key, keys.indexOf(shown.key), keys.length);
      if (to === undefined) return;
      evt.preventDefault();
      setChosen(keys[to]);
      evt.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')[to]?.focus();
    };

    return (
      <Box direction="Column" className={classNames(css.Window, className)} {...props} ref={ref}>
        {keys.length > 0 && (
          <>
            <div
              className={css.Tabs}
              role="tablist"
              aria-label="Reactions"
              tabIndex={-1}
              onKeyDown={handleKeyDown}
            >
              {keys.map((key) => {
                const group = given.get(key);
                return (
                  <Reaction
                    key={key}
                    id={tabId(key)}
                    role="tab"
                    aria-selected={key === shownKey}
                    aria-controls={key === shownKey ? panelId : undefined}
                    tabIndex={key === shownKey ? 0 : -1}
                    reaction={key}
                    shortcode={group?.shortcode}
                    count={group?.senders.length ?? 0}
                    onClick={() => setChosen(key)}
                  />
                );
              })}
            </div>
            <Line variant="Surface" size="300" />
          </>
        )}
        <Header variant="Surface" size="600" className={ViewerHead}>
          <Box grow="Yes" style={{ minWidth: 0 }}>
            <Text size="H3" truncate>
              {titleOf(shown)}
            </Text>
          </Box>
          <IconButton size="300" aria-label="Close reactions" onClick={requestClose}>
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        {shown && (
          <div
            className={css.Panel}
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId(shown.key)}
          >
            <Scroll visibility="Hover" hideTrack size="300">
              <Box direction="Column" className={css.Body}>
                <EmojiPreview emoji={shown.key} />
                {shown.key.startsWith('mxc://') && (
                  <AddToPack
                    key={shown.key}
                    seen={{ mxc: shown.key, shortcode: shown.shortcode ?? '', kind: 'emoji' }}
                  />
                )}
                <PeopleList roomId={roomId} userIds={shown.senders.map(({ userId }) => userId)} />
              </Box>
            </Scroll>
          </div>
        )}
      </Box>
    );
  }
);
