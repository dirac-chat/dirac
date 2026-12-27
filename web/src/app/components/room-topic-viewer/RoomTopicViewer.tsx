import React, { ComponentPropsWithRef, useId } from 'react';
import { Header, Icon, IconButton, Icons, Modal, Scroll, Text } from 'folds';
import Linkify from 'linkify-react';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { LINKIFY_OPTS, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { OwnDirection } from '../../styles/Text.css';
import { mobileOrTablet } from '../../utils/user-agent';
import * as css from './style.css';

type RoomTopicViewerProps = Omit<ComponentPropsWithRef<'div'>, 'children'> & {
  name: string;
  topic: string;
  requestClose: () => void;
};

/** All of a room's topic, under the room's name. */
export function RoomTopicViewer({ name, topic, requestClose, ...frame }: RoomTopicViewerProps) {
  const id = useId();
  // A sheet is the dialog itself, and has the name.
  const sheet = useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet();
  return (
    <Modal
      size="300"
      flexHeight
      {...(sheet ? undefined : { role: 'dialog', 'aria-modal': true, 'aria-labelledby': id })}
      {...frame}
    >
      <Header className={css.Head} variant="Surface" size="500">
        <Text
          as="h2"
          id={id}
          size="H4"
          dir="auto"
          className={`${css.Name} ${OwnDirection}`}
          truncate
        >
          {name}
        </Text>
        <IconButton
          type="button"
          size="300"
          radii="300"
          aria-label="Close"
          onClick={() => requestClose()}
        >
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Scroll size="300" hideTrack>
        <div className={css.Content}>
          <Text className={css.Topic} size="T300" priority="400">
            <Linkify options={LINKIFY_OPTS}>{scaleSystemEmoji(topic)}</Linkify>
          </Text>
        </div>
      </Scroll>
    </Modal>
  );
}
