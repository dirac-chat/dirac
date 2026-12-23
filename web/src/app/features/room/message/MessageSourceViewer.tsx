import React, { useEffect, useState } from 'react';
import { Box, Header, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
import { TextViewer } from '../../../components/text-viewer';
import { useCommand } from '../../../../backend/hooks';
import { EventItem } from '../../../../backend/protocol.gen';
import { readEventSource } from './eventSource';

type MessageSourceViewerProps = {
  roomId: string;
  /** The event as it was when its source was asked for. */
  item: EventItem;
  requestClose: () => void;
};

/**
 * The source of an event. It opens at once and is read in here: what was
 * closed before the source came does not open again over something else.
 */
export function MessageSourceViewer({ roomId, item, requestClose }: MessageSourceViewerProps) {
  const command = useCommand();
  const [text, setText] = useState<string>();

  useEffect(() => {
    let open = true;
    readEventSource(command, roomId, item).then((source) => {
      if (open) setText(source);
    });
    return () => {
      open = false;
    };
  }, [command, roomId, item]);

  if (text !== undefined) {
    return (
      <TextViewer
        data-vaul-no-drag
        name="Source Code"
        text={text}
        langName="json"
        requestClose={requestClose}
      />
    );
  }
  return (
    <Box direction="Column" style={{ height: '100%' }}>
      <Header size="400" style={{ padding: `0 ${config.space.S200}`, gap: config.space.S200 }}>
        <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
          <Icon size="50" src={Icons.ArrowLeft} />
        </IconButton>
        <Text size="T300" truncate>
          Source Code
        </Text>
      </Header>
      <Box grow="Yes" alignItems="Center" justifyContent="Center">
        <Spinner variant="Secondary" aria-label="Loading the source" />
      </Box>
    </Box>
  );
}
