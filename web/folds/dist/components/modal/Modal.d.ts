import React from "react";
export declare const Modal: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: Omit<React.PropsWithChildren<React.ComponentPropsWithRef<T>>, "as"> & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    size?: "300" | "400" | "500" | undefined;
    flexHeight?: boolean | undefined;
} & import("..").AsProp<T>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
