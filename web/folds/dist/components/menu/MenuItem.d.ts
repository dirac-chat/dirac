import React, { ReactNode } from "react";
declare type MenuItemProps = {
    before?: ReactNode;
    after?: ReactNode;
};
export declare const MenuItem: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "button">(props: import("..").AsOutProps<T, MenuItemProps & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    fill?: "Soft" | "None" | undefined;
    size?: "300" | "400" | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
}>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export {};
