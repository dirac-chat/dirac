import React, { FormEvent, useId } from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Text, config } from 'folds';
import { useAccount } from '../../../backend/hooks';
import { JoinRule, RoomType } from '../../../types/matrix/room';
import { BetaNoticeBadge } from '../../components/BetaNoticeBadge';
import { WhosePage } from '../../components/whose-page';
import { getMxIdServer } from '../../utils/matrix';
import { getRoomIconSrc } from '../../utils/room';
import { Act, RadioGroup, Segments, radioTab } from '../preferences/controls';
import { useAllowed } from '../preferences/homeserver';
import { Row, Toggle } from '../preferences/rows';
import { ADDRESS_TAKEN } from './create';
import { Access, Draft, accessOf, addressFits, addressOf, addressText, offersOf } from './draft';
import { Founders } from './Founders';
import { LeftOverNotice } from './LeftOverNotice';
import { PictureButton } from './PictureButton';
import { RoomVersionPick } from './RoomVersionPick';
import { useAddressTaken } from './useAddressTaken';
import type { useCreating } from './useCreating';
import type { useNewPicture } from './useNewPicture';
import { usualVersion } from './versions';
import { Reach } from '../space-rooms/page.css';
import * as css from './create.css';

const ACCESS: Record<Access, { name: string; rule: JoinRule }> = {
  space: { name: 'Space members', rule: JoinRule.Restricted },
  private: { name: 'Private', rule: JoinRule.Invite },
  public: { name: 'Public', rule: JoinRule.Public },
};

const ENCRYPTED =
  'Only the people in the room can read them, not the servers. This cannot be turned off later.';
const NOT_BEFORE = 'People who join without an invitation can’t read earlier messages.';

/** What the box asks, with its head and its buttons; the box around it is `CreateBox`. */
export function CreateForm({
  draft,
  onChange,
  space,
  picture,
  creating,
  more,
  onMore,
  phone,
  onClose,
}: {
  draft: Draft;
  onChange: (change: Partial<Draft>) => void;
  /** The space it is made in. */
  space?: string;
  picture: ReturnType<typeof useNewPicture>;
  creating: ReturnType<typeof useCreating>;
  /** Whether the rest of the questions show. */
  more: boolean;
  onMore: (more: boolean) => void;
  phone: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const server = getMxIdServer(useAccount()) ?? '';
  const versions = useAllowed()?.['m.room_versions'];
  const version = draft.version ?? usualVersion(versions);
  const access = accessOf(draft, !!space, version);
  const offers = offersOf(draft, !!space, version);
  const isSpace = draft.kind === 'space';
  const thing = isSpace ? 'space' : 'room';
  const iconOf = (rule: JoinRule) =>
    getRoomIconSrc(Icons, isSpace ? RoomType.Space : undefined, rule);

  const address = addressOf(draft);
  const fits = addressFits(address, server);
  const full = `#${address}:${server}`;
  const taken = useAddressTaken(offers.address && address && fits ? full : undefined);
  let wrong: string | undefined;
  if (offers.address && !fits) wrong = 'This address is too long.';
  else if (taken) wrong = ADDRESS_TAKEN;

  const { busy, problem, left, made } = creating;
  const ready = draft.name.trim() !== '' && !wrong && !made;
  const submit = (evt: FormEvent) => {
    evt.preventDefault();
    if (ready && !busy) creating.create(draft, version, picture.upload);
  };

  return (
    <form className={css.Box} onSubmit={submit} aria-labelledby={`${id}title`} data-create={thing}>
      <div className={classNames(css.Head, Reach)}>
        <div className={css.HeadWords}>
          <Text as="h2" id={`${id}title`} size="H4" className={css.Title} truncate>
            Create a {thing}
          </Text>
          {space && (
            <Text size="T200" priority="300" truncate>
              In {space}
            </Text>
          )}
        </div>
        <WhosePage phone={phone} />
        <IconButton
          type="button"
          size="300"
          radii="300"
          variant="Surface"
          fill="None"
          aria-label="Close"
          onClick={onClose}
        >
          <Icon src={Icons.Cross} />
        </IconButton>
      </div>
      <div className={css.Middle} data-create-scroll>
        <fieldset className={css.Fields} disabled={busy || !!made}>
          {!isSpace && (
            <div className={classNames(css.Kind, Reach)}>
              <Segments
                label="Kind of room"
                value={draft.voice ? 'voice' : 'chat'}
                options={[
                  { value: 'chat', label: 'Chat' },
                  { value: 'voice', label: 'Voice' },
                ]}
                onChange={(kind) => onChange({ voice: kind === 'voice' })}
              />
              {draft.voice && <BetaNoticeBadge />}
            </div>
          )}
          <div className={css.Named}>
            <PictureButton
              shown={picture.shown}
              onChoose={() => picture.choose().catch(() => undefined)}
              onRemove={picture.remove}
            />
            <div className={css.NameField}>
              <Text as="label" htmlFor={`${id}name`} size="T200" className={css.Label}>
                Name
              </Text>
              <div className={css.Field}>
                <Icon
                  src={
                    draft.voice
                      ? getRoomIconSrc(Icons, RoomType.Call, ACCESS[access].rule)
                      : iconOf(ACCESS[access].rule)
                  }
                  size="100"
                />
                <input
                  id={`${id}name`}
                  className={css.Input}
                  data-create-name
                  required
                  autoComplete="off"
                  value={draft.name}
                  onChange={(evt) => onChange({ name: evt.target.value })}
                />
              </div>
            </div>
          </div>
          <div>
            <Text as="label" htmlFor={`${id}topic`} size="T200" className={css.Label}>
              Topic <span className={css.Optional}>(optional)</span>
            </Text>
            <textarea
              id={`${id}topic`}
              className={css.Topic}
              value={draft.topic}
              onChange={(evt) => onChange({ topic: evt.target.value })}
            />
          </div>
          <div>
            <Text as="span" size="T200" className={css.Label} aria-hidden>
              Who can join
            </Text>
            <div className={css.Choices}>
              <RadioGroup label="Who can join">
                {offers.access.map((one) => (
                  <button
                    key={one}
                    type="button"
                    role="radio"
                    aria-checked={one === access}
                    tabIndex={radioTab(one === access)}
                    className={css.Choice}
                    onClick={() => onChange({ access: one })}
                  >
                    <Icon src={iconOf(ACCESS[one].rule)} size="200" />
                    <Text as="span" size="T300" className={css.ChoiceName}>
                      {ACCESS[one].name}
                    </Text>
                    <span className={css.Radio} data-on={one === access} aria-hidden />
                  </button>
                ))}
              </RadioGroup>
              {offers.address && (
                <div className={css.Within}>
                  <Text as="label" htmlFor={`${id}address`} size="T200" className={css.Label}>
                    Address <span className={css.Optional}>(optional)</span>
                  </Text>
                  <div
                    className={classNames(css.Field, css.FieldLow, css.WithinField)}
                    data-wrong={!!wrong}
                  >
                    <Icon src={Icons.Hash} size="50" />
                    <input
                      id={`${id}address`}
                      className={css.Input}
                      autoCapitalize="off"
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={!!wrong}
                      aria-describedby={wrong ? `${id}wrong` : undefined}
                      value={address}
                      onChange={(evt) => onChange({ address: addressText(evt.target.value) })}
                    />
                    <Text as="span" size="T300" className={css.Server} truncate>
                      :{server}
                    </Text>
                  </div>
                  {wrong && (
                    <Text id={`${id}wrong`} size="T200" className={css.Problem} role="alert">
                      {wrong}
                    </Text>
                  )}
                  <Toggle
                    title="Show it in Explore Rooms"
                    value={draft.listed}
                    onChange={(listed) => onChange({ listed })}
                  />
                </div>
              )}
            </div>
          </div>
          {offers.encrypt && (
            <Toggle
              title="Encrypt the messages"
              note={access === 'space' ? `${ENCRYPTED} ${NOT_BEFORE}` : ENCRYPTED}
              value={draft.encrypt}
              onChange={(encrypt) => onChange({ encrypt })}
            />
          )}
          <div className={css.More}>
            <button
              type="button"
              className={css.MoreButton}
              aria-expanded={more}
              onClick={() => onMore(!more)}
            >
              <Icon src={Icons.ChevronRight} size="50" className={css.Chevron} data-open={more} />
              <Text as="span" size="T300" style={{ fontWeight: config.fontWeight.W500 }}>
                Advanced
              </Text>
            </button>
            {more && (
              <>
                {offers.founders && (
                  <Founders
                    value={draft.founders}
                    onChange={(founders) => onChange({ founders })}
                  />
                )}
                {offers.knock && (
                  <Toggle
                    title="Knock to join"
                    note="People can ask to join."
                    value={draft.knock}
                    onChange={(knock) => onChange({ knock })}
                  />
                )}
                <Toggle
                  title="Allow federation"
                  note="People from other servers can join. This cannot be changed later."
                  value={draft.federate}
                  onChange={(federate) => onChange({ federate })}
                />
                {versions && (
                  <Row title={isSpace ? 'Space version' : 'Room version'}>
                    <span className={Reach}>
                      <RoomVersionPick
                        label={isSpace ? 'Space version' : 'Room version'}
                        versions={versions}
                        value={version}
                        onChange={(next) =>
                          onChange({ version: next === versions.default ? undefined : next })
                        }
                      />
                    </span>
                  </Row>
                )}
              </>
            )}
          </div>
        </fieldset>
      </div>
      <div className={css.Foot}>
        {problem && (
          <Text size="T200" className={css.FootProblem} role="alert">
            {problem}
          </Text>
        )}
        {left && (
          <LeftOverNotice
            className={css.LeftInFoot}
            left={left}
            subject={`The ${thing}`}
            space={space}
          />
        )}
        <div className={classNames(css.Acts, Reach)}>
          <Act onClick={onClose}>{left ? 'Close' : 'Cancel'}</Act>
          {left ? (
            <Act tone="Primary" busy={busy} onClick={() => creating.open(left.roomId)}>
              Open the {thing}
            </Act>
          ) : (
            <Act tone="Primary" submit busy={busy} disabled={!ready && !busy}>
              Create {thing}
            </Act>
          )}
        </div>
      </div>
    </form>
  );
}
