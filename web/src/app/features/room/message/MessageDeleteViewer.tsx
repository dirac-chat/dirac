import React, { FormEventHandler, useCallback, useId } from 'react';
import {
  Box,
  Button,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Spinner,
  Text,
  as,
  color,
  config,
} from 'folds';
import { EventItem, Focus } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useStreamList } from '../../../../backend/hooks';
import { Announced } from '../../../components/Announced';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { MeantPresses } from '../../../hooks/useMeantPress';
import { sameMessage } from './messageViewer';

export type MessageDeleteViewerProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  requestClose: () => void;
};

/**
 * Body of the Delete (redact) confirmation. Rendered by
 * {@link MessageViewerRenderer} inside a `DrawerOrModal`, so on mobile it is a
 * bottom-sheet that replaces the message menu rather than a modal stuck behind
 * it.
 */
export const MessageDeleteViewer = as<'div', MessageDeleteViewerProps>(
  ({ roomId, focus, showHidden, item, requestClose, ...props }, ref) => {
    const id = useId();
    const command = useCommand();
    const items = useStreamList('timeline', { roomId, focus, showHidden }, useAccount());
    // One that is not there is refused.
    const itemId = (sameMessage(items, item) ?? item).id;

    const [deleteState, deleteMessage] = useAsyncCallback(
      useCallback(
        (reason?: string) =>
          command('timeline.redact', {
            roomId,
            focus,
            showHidden,
            itemId,
            reason: reason || undefined,
          }),
        [command, roomId, focus, showHidden, itemId]
      )
    );

    const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
      evt.preventDefault();
      if (deleteState.status === AsyncStatus.Loading || deleteState.status === AsyncStatus.Success)
        return;
      const target = evt.target as HTMLFormElement | undefined;
      const reasonInput = target?.reasonInput as HTMLInputElement | undefined;
      const reason = reasonInput && reasonInput.value.trim();
      // Close on success; on failure stay open — the error is surfaced inline via
      // deleteState. The no-op rejection handler avoids an unhandled rejection.
      deleteMessage(reason).then(
        () => requestClose(),
        () => undefined
      );
    };

    return (
      <Box direction="Column" {...props} ref={ref}>
        <Header
          style={{
            padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
            borderBottomWidth: config.borderWidth.B300,
          }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">Delete Message</Text>
          </Box>
          <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box
          as="form"
          onSubmit={handleSubmit}
          style={{ padding: config.space.S400 }}
          direction="Column"
          gap="400"
        >
          <Text priority="400">You can’t undo this.</Text>
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor={`${id}reason`} size="L400">
              Reason{' '}
              <Text as="span" size="T200">
                (optional)
              </Text>
            </Text>
            <Input id={`${id}reason`} name="reasonInput" variant="Background" />
            <Announced>
              {deleteState.status === AsyncStatus.Error && (
                <Text style={{ color: color.Critical.Main }} size="T300">
                  Couldn’t delete the message. Try again.
                </Text>
              )}
            </Announced>
          </Box>
          <MeantPresses opens>
            <Button
              type="submit"
              variant="Critical"
              before={
                deleteState.status === AsyncStatus.Loading ? (
                  <Spinner fill="Solid" variant="Critical" size="200" />
                ) : undefined
              }
              aria-disabled={deleteState.status === AsyncStatus.Loading}
            >
              <Text size="B400">
                {deleteState.status === AsyncStatus.Loading ? 'Deleting...' : 'Delete'}
              </Text>
            </Button>
          </MeantPresses>
        </Box>
      </Box>
    );
  }
);
