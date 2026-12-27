import React, { useState } from 'react';
import { Icon, IconButton, Icons, MenuItem, Text } from 'folds';
import { useCallControlState } from '../../plugins/call/hooks';
import type { OwnCall } from '../../plugins/own-call/OwnCall';
import { CallMenu } from '../call/CallMenu';
import { CallSettings } from './CallSettings';
import { CallReaction, FIRST_REACTIONS, MORE_REACTIONS } from './reactions';
import { useStage } from './useStage';
import * as css from './ownCall.css';

/** One's hand and reactions, the first at once and the rest on request. */
function Reactions({ call, onDone }: { call: OwnCall; onDone: () => void }) {
  const [all, setAll] = useState(false);
  const up = useStage(call).people.some(({ own, hand }) => own && hand !== undefined);
  const button = ({ emoji, name }: CallReaction) => (
    <button
      key={name}
      type="button"
      className={css.React}
      onClick={() => {
        call.ask({ what: 'react', emoji, name });
        onDone();
      }}
    >
      {emoji}
    </button>
  );
  return (
    <div className={css.Reactions}>
      <button
        type="button"
        className={css.RaiseHand}
        aria-label={up ? 'Lower My Hand' : 'Raise My Hand'}
        aria-pressed={up}
        onClick={() => {
          call.ask({ what: 'hand', on: !up });
          onDone();
        }}
      >
        ✋
      </button>
      {FIRST_REACTIONS.map(button)}
      {all ? (
        MORE_REACTIONS.map(button)
      ) : (
        <button
          type="button"
          className={css.React}
          aria-label="Show more reactions"
          onClick={() => setAll(true)}
        >
          <Icon size="200" src={Icons.ChevronBottom} />
        </button>
      )}
    </div>
  );
}

/** What else there is to do in a call. */
export function CallOptions({ call }: { call: OwnCall }) {
  const { control } = call;
  const { spotlight, video } = useCallControlState(control);
  const [settings, setSettings] = useState(false);
  const options: [string, string, () => void][] = [
    ['layout', spotlight ? 'Grid View' : 'Spotlight View', () => control.setSpotlight(!spotlight)],
    ...(video
      ? [['flip', 'Flip Camera', () => call.ask({ what: 'flip' })] as [string, string, () => void]]
      : []),
    ['settings', 'Call Settings', () => setSettings(true)],
  ];
  return (
    <>
      <CallMenu
        align="Center"
        button={(open, press) => (
          <IconButton
            type="button"
            aria-label="Call options"
            aria-expanded={open}
            onClick={press}
            outlined
            fill="Soft"
            variant="Surface"
            size="400"
            radii="400"
          >
            <Icon src={Icons.VerticalDots} size="400" />
          </IconButton>
        )}
      >
        {(close) => (
          <>
            <Reactions call={call} onDone={close} />
            {options.map(([key, name, act]) => (
              <MenuItem
                key={key}
                type="button"
                size="300"
                radii="300"
                variant="Surface"
                onClick={() => {
                  act();
                  close();
                }}
              >
                <Text truncate size="B300">
                  {name}
                </Text>
              </MenuItem>
            ))}
          </>
        )}
      </CallMenu>
      {settings && <CallSettings onClose={() => setSettings(false)} />}
    </>
  );
}
