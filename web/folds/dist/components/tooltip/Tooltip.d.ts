import React, { ReactNode, RefCallback } from "react";
import { Align, Position } from "../util";
export declare const TooltipContainerProvider: React.Provider<Element | DocumentFragment | undefined>;
export declare const useTooltipContainer: () => Element | DocumentFragment | undefined;
export declare const Tooltip: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: Omit<React.PropsWithChildren<React.ComponentPropsWithRef<T>>, "as"> & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
} & import("..").AsProp<T>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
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
export declare const TooltipProvider: <T extends React.ElementType<any, keyof React.JSX.IntrinsicElements> = "div">(props: import("..").AsOutProps<T, TooltipProviderProps>) => React.ReactElement<unknown, string | React.JSXElementConstructor<any>> | null;
export {};
