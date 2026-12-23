import React from 'react';
import { Text } from 'folds';
import {
  CompactLayout,
  MessageBase,
  ModernLayout,
  Time,
  Username,
} from '../../../components/message';
import { useNameColor } from '../../../hooks/useNameColor';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { AccountFace, DrawnFace } from '../faces';
import { useSetting } from '../../../state/preferences';
import finn from './art/finn.svg';
import iris from './art/iris.svg';
import * as css from './appearance.css';

type Line = {
  name: string;
  face: React.ReactNode;
  color?: string;
  text: string;
  minutes: number;
};

/** A few messages as the chats show them, changing with the settings beside them. */
export function ChatPreview({ who }: { who: AccountSummary }) {
  const [layout] = useSetting('messageLayout');
  const [spacing] = useSetting('messageSpacing');
  const [fromPictures] = useSetting('pictureNameColors');
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const own = useNameColor({ color: 'var(--mx-uc-6)' }, who.avatarUrl);

  const lines: Line[] = [
    {
      name: 'Finn',
      face: <DrawnFace src={finn} name="Finn" />,
      color: fromPictures ? '#a893dc' : 'var(--mx-uc-1)',
      text: 'First time shooting the Perseids. Worth staying up for.',
      minutes: 9,
    },
    {
      name: 'Iris Vale',
      face: <DrawnFace src={iris} name="Iris Vale" />,
      color: fromPictures ? '#7dbb87' : 'var(--mx-uc-3)',
      text: 'That streak over the ridge is perfect.',
      minutes: 6,
    },
    {
      name: nameOf(who),
      face: <AccountFace who={who} />,
      color: own,
      text: 'Another trip tomorrow?',
      minutes: 2,
    },
  ];
  const now = Date.now();
  return (
    <div
      className={css.Preview}
      inert
      role="img"
      aria-label="How messages look with these settings"
    >
      {lines.map((line, index) => {
        const name = (
          <Username style={{ color: line.color }}>
            <Text as="span" size="T400" truncate>
              <b>{line.name}</b>
            </Text>
          </Username>
        );
        const when = (
          <Time
            ts={now - line.minutes * 60_000}
            compact
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        );
        return (
          <MessageBase key={line.name} space={index === 0 ? '200' : spacing}>
            {layout === 'compact' ? (
              <CompactLayout
                before={
                  <>
                    {when}
                    {name}
                  </>
                }
              >
                <Text size="T400">{line.text}</Text>
              </CompactLayout>
            ) : (
              <ModernLayout before={line.face}>
                <div className={css.PreviewHead}>
                  {name}
                  {when}
                </div>
                <Text size="T400">{line.text}</Text>
              </ModernLayout>
            )}
          </MessageBase>
        );
      })}
    </div>
  );
}
