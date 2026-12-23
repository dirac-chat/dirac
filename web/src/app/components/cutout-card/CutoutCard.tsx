import React from 'react';
import classNames from 'classnames';
import { ContainerColor as Surface, as } from 'folds';
import { ContainerColor } from '../../styles/ContainerColor.css';
import * as css from './CutoutCard.css';

type CutoutCardProps = {
  variant?: Surface;
};
export const CutoutCard = as<'div', CutoutCardProps>(
  ({ as: AsCutoutCard = 'div', variant, className, ...props }, ref) => (
    <AsCutoutCard
      className={classNames(ContainerColor({ variant }), css.CutoutCard, className)}
      {...props}
      ref={ref}
    />
  )
);
