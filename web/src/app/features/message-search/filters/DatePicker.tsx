import React, { useState } from 'react';
import { Button, Icon, Icons, Text } from 'folds';
import { PickFrame, Picker, PickerTrigger } from './PickBox';
import * as css from './pick.css';

type DateProps = {
  title: string;
  /** The day and time, as a field for both has them. */
  value?: string;
  min?: string;
  max?: string;
  onChange: (value?: string) => void;
};

function DateBox({
  title,
  value,
  min,
  max,
  onChange,
  onClose,
}: DateProps & { onClose: () => void }) {
  const [draft, setDraft] = useState(value ?? '');
  // Both as `YYYY-MM-DDTHH:MM`, which sorts as it is.
  const fits = !!draft && (!min || draft >= min) && (!max || draft <= max);
  const save = (next?: string) => {
    onChange(next);
    onClose();
  };
  return (
    <PickFrame
      title={title}
      onClose={onClose}
      fields={
        <div className={css.Field}>
          <Icon size="100" src={Icons.RecentClock} className={css.FieldSign} />
          <input
            type="datetime-local"
            className={css.Input}
            aria-label={title}
            value={draft}
            min={min}
            max={max}
            onChange={(evt) => setDraft(evt.target.value)}
            onKeyDown={(evt) => {
              if (evt.key !== 'Enter' || evt.repeat) return;
              evt.preventDefault();
              if (fits) save(draft);
            }}
          />
        </div>
      }
    >
      <div className={css.DateFoot}>
        {value && (
          <Button
            size="300"
            radii="400"
            variant="Secondary"
            fill="Soft"
            onClick={() => save(undefined)}
          >
            <Text as="span" size="B300">
              Clear
            </Text>
          </Button>
        )}
        <Button size="300" radii="400" disabled={!fits} onClick={() => save(draft)}>
          <Text as="span" size="B300">
            Save
          </Text>
        </Button>
      </div>
    </PickFrame>
  );
}

/** The time a search begins or ends at, in the zone chosen in the settings. */
export function DatePicker({ trigger, ...date }: DateProps & { trigger?: PickerTrigger }) {
  return (
    <Picker title={date.title} trigger={trigger}>
      {(close) => <DateBox {...date} onClose={close} />}
    </Picker>
  );
}
