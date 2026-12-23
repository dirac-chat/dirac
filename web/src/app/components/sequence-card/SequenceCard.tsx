import React, { ComponentProps } from 'react';
import classNames from 'classnames';
import { Box, as } from 'folds';
import { ContainerColor, ContainerColorVariants } from '../../styles/ContainerColor.css';
import * as css from './style.css';

type SequenceCardProps = ComponentProps<typeof Box> &
  ContainerColorVariants & {
    radii?: keyof typeof css.radii;
  };
export const SequenceCard = as<'div', SequenceCardProps>(
  ({ variant, radii = '400', className, ...props }, ref) => (
    <Box
      className={classNames(
        ContainerColor({ variant }),
        css.SequenceCard,
        css.radii[radii],
        className
      )}
      {...props}
      ref={ref}
    />
  )
);
