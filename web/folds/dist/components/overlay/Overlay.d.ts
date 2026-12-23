import React, { ReactNode } from "react";
export declare const OverlayContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const useOverlayContainer: () => Element | DocumentFragment | undefined;
export type OverlayProps = {
    open: boolean;
    container?: Element | DocumentFragment;
    backdrop?: ReactNode;
};
export declare const Overlay: <T extends React.ElementType = "div">(props: import("..").AsOutProps<T, OverlayProps>) => ReturnType<(props: import("..").AsInProps<"div", OverlayProps>, ref: React.Ref<HTMLDivElement> | undefined) => React.ReactElement | null>;
export declare const OverlayBackdrop: <T extends React.ElementType = "div">(props: import("..").AsOutProps<T, object>) => ReturnType<(props: import("..").AsInProps<"div", object>, ref: React.Ref<HTMLDivElement> | undefined) => React.ReactElement | null>;
export declare const OverlayCenter: <T extends React.ElementType = "div">(props: import("..").AsOutProps<T, object>) => ReturnType<(props: import("..").AsInProps<"div", object>, ref: React.Ref<HTMLDivElement> | undefined) => React.ReactElement | null>;
