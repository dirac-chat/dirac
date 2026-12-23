import React, { ReactNode } from 'react';
import { PhoneNav } from '../../components/page';
import { Home } from './home';

/**
 * A page that belongs to no list, as Create Space or the way into a space
 * the account is not in. It stands alone beside the rail; on a phone, where
 * a page always lies over a list, that list is Home's.
 */
export function PageOverHome({ children }: { children: ReactNode }) {
  return (
    <>
      <PhoneNav>
        <Home />
      </PhoneNav>
      {children}
    </>
  );
}
