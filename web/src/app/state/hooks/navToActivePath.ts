import type { NavToActivePathAtom } from '../navToActivePath';
import { provided } from './provided';

export const [NavToActivePathProvider, useNavToActivePathAtom] =
  provided<NavToActivePathAtom>('the places last open');
