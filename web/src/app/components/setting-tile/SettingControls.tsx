import React, { ComponentProps, createContext, forwardRef, useContext, useId } from 'react';
import { as, Button, Checkbox, Chip, Input, Switch } from 'folds';

type SettingRow = { titleId?: string; descriptionId?: string };

/** The row a control stands in; `SettingTile` provides it. */
export const SettingRowContext = createContext<SettingRow>({});

/** The row's title as the control's name, and its description. */
const useRowNames = () => {
  const { titleId, descriptionId } = useContext(SettingRowContext);
  return { 'aria-labelledby': titleId, 'aria-describedby': descriptionId };
};

/** As `useRowNames`, for a button that shows the value chosen: the name is the title, then the value. */
const useRowValueNames = (givenId?: string) => {
  const ownId = useId();
  const id = givenId ?? ownId;
  const { titleId, descriptionId } = useContext(SettingRowContext);
  return {
    id,
    'aria-labelledby': titleId && `${titleId} ${id}`,
    'aria-describedby': descriptionId,
  };
};

/** The switch of a `SettingTile`, named by the row. */
export const SettingSwitch = forwardRef<HTMLButtonElement, ComponentProps<typeof Switch>>(
  (props, ref) => <Switch {...useRowNames()} {...props} ref={ref} />
);

/** The checkbox of a `SettingTile`, named by the row. */
export const SettingCheckbox = forwardRef<HTMLInputElement, ComponentProps<typeof Checkbox>>(
  (props, ref) => <Checkbox {...useRowNames()} {...props} ref={ref} />
);

/** The field of a `SettingTile`, named by the row. */
export const SettingInput = forwardRef<HTMLInputElement, ComponentProps<typeof Input>>(
  (props, ref) => <Input {...useRowNames()} {...props} ref={ref} />
);

/** The drop-down button of a `SettingTile`, named by the row and the value it shows. */
export const SettingMenuButton = as<'button', ComponentProps<typeof Button>>(
  ({ id, ...props }, ref) => <Button {...props} {...useRowValueNames(id)} ref={ref} />
);

/** As `SettingMenuButton`, for a chip. */
export const SettingMenuChip = as<'button', ComponentProps<typeof Chip>>(
  ({ id, ...props }, ref) => <Chip {...props} {...useRowValueNames(id)} ref={ref} />
);
