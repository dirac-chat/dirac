import React, { AllHTMLAttributes, CSSProperties, forwardRef, ReactNode } from "react";
import classNames from "classnames";
import * as css from "./Input.css";

type PlaceholderFieldProps = {
  placeholder?: string;
  className?: string;
  style?: CSSProperties;
  /** The field: an input whose own placeholder is not painted (`placeholderInputClass`). */
  children: ReactNode;
};

/**
 * Modified for Dirac: draws a field's placeholder over it, ending in an
 * ellipsis also while the field has focus. The input keeps its placeholder
 * attribute for assistive technology and gives it the class
 * `placeholderInputClass`, which leaves it unpainted.
 */
export function PlaceholderField({ placeholder, className, style, children }: PlaceholderFieldProps) {
  return (
    <span className={classNames(css.InputPlaceholderField, className)} style={style}>
      {children}
      {placeholder && (
        <span aria-hidden className={css.InputPlaceholder}>
          {placeholder}
        </span>
      )}
    </span>
  );
}
export const placeholderInputClass = css.InputPlaceholderInput;

type InputProps = Omit<AllHTMLAttributes<HTMLInputElement>, "size"> & {
  before?: ReactNode;
  after?: ReactNode;
  inputSize?: number;
  /** Draw the placeholder over the field, so it ends in an ellipsis also while focused. */
  drawnPlaceholder?: boolean;
};

export const Input = forwardRef<HTMLInputElement, InputProps & css.InputVariants>(
  (
    {
      className,
      style,
      variant,
      size,
      inputSize = 1,
      outlined,
      radii,
      before,
      after,
      drawnPlaceholder,
      ...props
    },
    ref
  ) => {
    const input = (
      <input
        className={classNames(css.InputInput, drawnPlaceholder && css.InputPlaceholderInput)}
        size={inputSize}
        {...props}
        ref={ref}
      />
    );
    return (
      <div
        className={classNames(css.Input({ variant, size, outlined, radii }), className)}
        style={style}
        data-ui-before={before ? true : undefined}
        data-ui-after={after ? true : undefined}
      >
        {before}
        {drawnPlaceholder ? (
          <PlaceholderField placeholder={props.placeholder}>{input}</PlaceholderField>
        ) : (
          input
        )}
        {after}
      </div>
    );
  }
);
