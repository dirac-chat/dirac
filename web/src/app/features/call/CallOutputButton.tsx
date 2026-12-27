import React, { MouseEventHandler, useEffect, useState } from 'react';
import {
  Box,
  config,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Text,
  Tooltip,
  TooltipProvider,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { keepsCalls, listsCallOutputs } from '../../host/ways';
import { useHeldCall } from '../../plugins/call/hooks';
import type { RunningControl } from '../../plugins/call/running';
import { stopPropagation } from '../../utils/keyboard';
import {
  CallOutput,
  callOutputs,
  chooseCallOutput,
  onCallOutputs,
  pickCallOutput,
} from '../../utils/shellCall';
import { outputIcon } from './outputIcons';
import { outputName } from './outputText';

/** Where the sound of the call can go, where the app's shell decides that; else nothing. */
const useCallOutputs = (): CallOutput[] => {
  const [outputs, setOutputs] = useState<CallOutput[]>([]);
  useEffect(() => {
    if (!keepsCalls()) return undefined;
    let told = false;
    const stop = onCallOutputs((now) => {
      told = true;
      setOutputs(now);
    });
    callOutputs().then(
      (now) => {
        // What was told meanwhile is newer.
        if (!told) setOutputs(now);
      },
      () => undefined
    );
    return () => {
      told = true;
      stop();
    };
  }, []);
  return outputs;
};

type CallOutputButtonProps = {
  control: RunningControl;
  /** Told with the text to show when the sound could not go where the user chose, else nothing. */
  onFailure: (text: string | undefined) => void;
};

/**
 * Shows where the sound of the call goes, and lets the user choose. The page's own list (Android)
 * is there with more than one place, and not while a phone call holds the call, which then says
 * where it goes. The system's list (iOS) is always to be had.
 */
export function CallOutputButton({ control, onFailure }: CallOutputButtonProps) {
  const outputs = useCallOutputs();
  const held = useHeldCall(control);
  const [cords, setCords] = useState<RectCords>();
  useEffect(() => {
    if (held) setCords(undefined);
  }, [held]);
  const current = outputs.find((output) => output.current);
  const system = listsCallOutputs() === 'system';
  if ((outputs.length < 2 && !system) || !current) return null;

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const box = evt.currentTarget.getBoundingClientRect();
    if (system) pickCallOutput(box).catch(() => undefined);
    else setCords(box);
  };
  const choose = (output: CallOutput) => {
    setCords(undefined);
    onFailure(undefined);
    if (output.current) return;
    chooseCallOutput(output.id).catch(() =>
      onFailure(`Couldn’t switch audio. Still using ${outputName(current)}.`)
    );
  };
  const label = `Change call audio output. ${outputName(current)} selected.`;

  return (
    <PopOut
      anchor={cords}
      position="Top"
      align="Center"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setCords(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu role="menu" aria-label="Call audio output" data-testid="call-outputs">
            <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
              <Box style={{ padding: `${config.space.S100} ${config.space.S200}` }}>
                <Text size="L400" priority="300">
                  Call audio output
                </Text>
              </Box>
              {outputs.map((output) => (
                <MenuItem
                  key={output.id}
                  size="400"
                  variant={output.current ? 'Primary' : 'Surface'}
                  radii="300"
                  role="menuitemradio"
                  aria-checked={output.current}
                  onClick={() => choose(output)}
                  before={<Icon size="100" src={outputIcon[output.kind]} />}
                  after={output.current ? <Icon size="100" src={Icons.Check} /> : undefined}
                >
                  <Text style={{ flexGrow: 1 }} size="T300" truncate>
                    {outputName(output)}
                  </Text>
                </MenuItem>
              ))}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <TooltipProvider
        position="Top"
        delay={500}
        tooltip={
          <Tooltip>
            <Text size="T200">{outputName(current)}</Text>
          </Tooltip>
        }
      >
        {(anchorRef) => (
          <IconButton
            ref={anchorRef}
            variant="Surface"
            fill="Soft"
            radii="400"
            size="400"
            onClick={open}
            disabled={held && !system}
            outlined
            aria-haspopup="menu"
            aria-expanded={!!cords}
            aria-label={label}
            data-testid="call-output"
          >
            <Icon size="400" src={outputIcon[current.kind]} />
          </IconButton>
        )}
      </TooltipProvider>
    </PopOut>
  );
}
