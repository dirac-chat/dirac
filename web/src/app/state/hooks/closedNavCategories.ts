import type { ClosedNavCategoriesAtom } from '../closedNavCategories';
import { provided } from './provided';

export const [ClosedNavCategoriesProvider, useClosedNavCategoriesAtom] =
  provided<ClosedNavCategoriesAtom>('the closed sections');
