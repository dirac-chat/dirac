import React, { ReactNode } from "react";
export declare const OverlayContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const useOverlayContainer: () => Element | DocumentFragment | undefined;
export declare type OverlayProps = {
    open: boolean;
    container?: Element | DocumentFragment;
    backdrop?: ReactNode;
};
export declare const Overlay: <T extends React.ElementType<any> = "div">(props: import("..").AsOutProps<T, OverlayProps>) => React.ReactElement<any, string | React.JSXElementConstructor<any>> | null;
export declare const OverlayBackdrop: <T extends React.ElementType<any> = "div">(props: import("..").AsOutProps<T, object>) => React.ReactElement<any, string | React.JSXElementConstructor<any>> | null;
export declare const OverlayCenter: <T extends React.ElementType<any> = "div">(props: import("..").AsOutProps<T, object>) => React.ReactElement<any, string | React.JSXElementConstructor<any>> | null;
