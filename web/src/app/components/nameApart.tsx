import React, { ReactNode } from 'react';
import { setsDirection } from '../utils/linkWords';

/** A name within other words, which stay the way they run whatever is in it. */
export const nameApart = (name: string): ReactNode =>
  setsDirection(name) ? <bdi>{name}</bdi> : name;
