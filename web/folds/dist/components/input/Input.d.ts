import React, { CSSProperties, ReactNode } from "react";
declare type PlaceholderFieldProps = {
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
export declare function PlaceholderField({ placeholder, className, style, children }: PlaceholderFieldProps): React.JSX.Element;
export declare const placeholderInputClass: string;
export declare const Input: React.ForwardRefExoticComponent<Omit<React.AllHTMLAttributes<HTMLInputElement>, "size"> & {
    before?: ReactNode;
    after?: ReactNode;
    inputSize?: number | undefined;
    /** Draw the placeholder over the field, so it ends in an ellipsis also while focused. */
    drawnPlaceholder?: boolean | undefined;
} & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    size?: "300" | "400" | "500" | undefined;
    outlined?: boolean | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
} & React.RefAttributes<HTMLInputElement>>;
export {};
