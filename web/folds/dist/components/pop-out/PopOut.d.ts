import React, { ReactNode } from "react";
import { Align, Position, RectCords } from "../util";
export declare const PopOutContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const usePopOutContainer: () => Element | DocumentFragment | undefined;
export interface PopOutProps {
    anchor?: RectCords;
    position?: Position;
    align?: Align;
    offset?: number;
    alignOffset?: number;
    content: ReactNode;
    container?: Element | DocumentFragment;
}
export declare const PopOut: <T extends React.ElementType<any> = "div">(props: import("..").AsOutProps<T, PopOutProps>) => React.ReactElement<any, string | React.JSXElementConstructor<any>> | null;
