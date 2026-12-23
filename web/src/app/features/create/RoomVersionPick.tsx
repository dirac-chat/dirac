import React, { useMemo } from 'react';
import { Pick } from '../preferences/controls';
import { RoomVersions, versionOptions } from './versions';

/** Which version a room gets, with the homeserver's own choice marked. */
export function RoomVersionPick({
  label,
  versions,
  value,
  onChange,
  disabled,
}: {
  label: string;
  versions: RoomVersions;
  value: string;
  onChange: (version: string) => void;
  disabled?: boolean;
}) {
  const options = useMemo(() => versionOptions(versions), [versions]);
  return (
    <Pick label={label} value={value} options={options} onChange={onChange} disabled={disabled} />
  );
}
