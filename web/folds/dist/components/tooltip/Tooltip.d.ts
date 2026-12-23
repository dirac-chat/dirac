import React, { ReactNode, RefCallback } from "react";
import { Align, Position } from "../util";
import * as css from "./Tooltip.css";
export declare const TooltipContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const useTooltipContainer: () => Element | DocumentFragment | undefined;
export declare const Tooltip: <T extends React.ElementType = "div">(props: import("..").AsOutProps<T, css.TooltipVariants>) => ReturnType<(props: import("..").AsInProps<"div", css.TooltipVariants>, ref: React.Ref<HTMLDivElement> | undefined) => React.ReactElement | null>;
interface TooltipProviderProps {
    position?: Position;
    align?: Align;
    offset?: number;
    alignOffset?: number;
    delay?: number;
    tooltip: ReactNode;
    children: (triggerRef: RefCallback<HTMLElement | SVGElement>) => ReactNode;
    container?: Element | DocumentFragment;
}
export declare const TooltipProvider: <T extends React.ElementType = "div">(props: import("..").AsOutProps<T, TooltipProviderProps>) => ReturnType<(props: import("..").AsInProps<"div", TooltipProviderProps>, ref: React.Ref<HTMLDivElement> | undefined) => React.ReactElement | null>;
export {};
