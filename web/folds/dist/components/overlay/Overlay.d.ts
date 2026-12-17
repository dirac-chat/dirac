import React, { ReactNode } from "react";
export declare const OverlayContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const useOverlayContainer: () => Element | DocumentFragment | undefined;
export declare type OverlayProps = {
    open: boolean;
    container?: Element | DocumentFragment;
    backdrop?: ReactNode;
};
export declare const Overlay: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: import("..").AsOutProps<T, OverlayProps>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export declare const OverlayBackdrop: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: import("..").AsOutProps<T, object>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export declare const OverlayCenter: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: import("..").AsOutProps<T, object>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
