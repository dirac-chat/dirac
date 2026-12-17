import React from "react";
export declare const Avatar: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "span">(props: Omit<React.PropsWithChildren<React.ComponentPropsWithRef<T>>, "as"> & {
    size?: "200" | "300" | "400" | "500" | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
} & import("..").AsProp<T>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export declare const AvatarImage: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "img">(props: import("..").AsOutProps<T, object>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export declare const AvatarFallback: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "span">(props: import("..").AsOutProps<T, object>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
