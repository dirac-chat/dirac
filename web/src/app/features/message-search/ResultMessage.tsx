import React, { ReactNode } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts } from 'linkifyjs';
import type { IImageContent } from '../../../types/matrix/common';
import { RenderMessageContent } from '../../components/RenderMessageContent';
import { ImageViewer } from '../../components/image-viewer';
import { Image } from '../../components/media';
import { ImageContent, MSticker, RedactedContent } from '../../components/message';
import * as htmlCss from '../../styles/CustomHtml.css';
import { readPollStart } from '../../utils/pollContent';
import { plainBodyOf } from '../../utils/room';
import { asObject } from '../room/timelineImages';
import type { SearchEvent } from './searchIndex';

/** What a list of results gives all of its messages: the same objects from one drawing to the next. */
export type MessageLook = {
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: Opts;
  highlightRegex?: RegExp;
  mediaAutoLoad: boolean;
  urlPreview: boolean;
};

type Content = Record<string, unknown>;

const FILELESS = new Map([
  ['m.image', 'Image attachment'],
  ['m.video', 'Video attachment'],
  ['m.file', 'File attachment'],
  ['m.audio', 'Audio attachment'],
  ['m.location', 'Location'],
]);

const hasFile = ({ url, file }: Content): boolean =>
  typeof url === 'string' || (typeof file === 'object' && file !== null);

/** What a message without its file is called: the index keeps none. */
const filelessName = (type: string, content: Content): string | undefined => {
  if (hasFile(content)) return undefined;
  if (type === 'm.sticker') return 'Sticker';
  if (type !== 'm.room.message' || typeof content.msgtype !== 'string') return undefined;
  return FILELESS.get(content.msgtype);
};

function Fileless({ name, words }: { name: string; words?: ReactNode }) {
  return (
    <Box alignItems="Center" gap="200">
      <Icon size="200" src={Icons.File} />
      <Box direction="Column" style={{ minWidth: 0 }}>
        <Text size="T400">{name}</Text>
        {words && (
          <Text size="T300" priority="300">
            {words}
          </Text>
        )}
      </Box>
    </Box>
  );
}

const ANSWERS_SHOWN = 5;

function Poll({ content }: { content: Content }) {
  const poll = readPollStart(content);
  if (!poll) {
    return (
      <Text size="T300" priority="300">
        Poll
      </Text>
    );
  }
  return (
    <Box direction="Column" gap="100">
      <Text size="T400">
        <b>{poll.question || 'Poll'}</b>
      </Text>
      {poll.answers.slice(0, ANSWERS_SHOWN).map(({ text }, place) => (
        // Two answers can be the same in everything but their place.
        // eslint-disable-next-line react/no-array-index-key
        <Text key={place} size="T300" priority="300">
          {text}
        </Text>
      ))}
    </Box>
  );
}

type ResultMessageProps = {
  event: SearchEvent;
  look: MessageLook;
  senderName: string;
  nameShared: boolean;
};

/** What was found: the message as far as a search has it. */
export function ResultMessage({ event, look, senderName, nameShared }: ResultMessageProps) {
  const { type, sender, room_id: roomId, unsigned } = event;
  if (unsigned?.redacted_because) {
    return <RedactedContent reason={unsigned.redacted_because.content?.reason} />;
  }
  const sent = asObject(event.content);
  const edited = asObject(sent['m.new_content']);
  const content: Content = Object.keys(edited).length > 0 ? edited : sent;
  const fileless = filelessName(type, content);
  if (fileless) return <Fileless name={fileless} words={plainBodyOf(content)} />;

  switch (type) {
    case 'm.room.message':
      return (
        <RenderMessageContent
          roomId={roomId}
          displayName={senderName}
          nameShared={nameShared}
          senderId={sender}
          msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
          ts={event.origin_server_ts}
          getContent={<T,>() => content as T}
          mediaAutoLoad={look.mediaAutoLoad}
          urlPreview={look.urlPreview}
          htmlReactParserOptions={look.htmlReactParserOptions}
          linkifyOpts={look.linkifyOpts}
          highlightRegex={look.highlightRegex}
          outlineAttachment
        />
      );
    case 'm.sticker':
      return (
        <MSticker
          content={content as unknown as IImageContent}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={look.mediaAutoLoad}
              senderId={sender}
              renderImage={(image) => <Image {...image} />}
              renderViewer={(viewer) => <ImageViewer {...viewer} />}
            />
          )}
        />
      );
    case 'm.poll.start':
    case 'org.matrix.msc3381.poll.start':
      return <Poll content={content} />;
    default:
      return (
        <Text size="T400" priority="300">
          <code className={htmlCss.Code}>{type}</code> event
        </Text>
      );
  }
}
