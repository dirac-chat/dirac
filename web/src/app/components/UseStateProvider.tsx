import { Dispatch, ReactElement, SetStateAction, useState } from 'react';

type UseStateProviderProps<T> = {
  initial: T | (() => T);
  children: (value: T, setter: Dispatch<SetStateAction<T>>) => ReactElement;
};

/**
 * State for one place in the page, such as whether its menu is open: a change
 * renders what is inside and nothing around it.
 */
export function UseStateProvider<T>({ initial, children }: UseStateProviderProps<T>) {
  const [value, setValue] = useState(initial);
  return children(value, setValue);
}
