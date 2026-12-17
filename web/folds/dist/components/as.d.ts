import { ElementType, ReactElement } from "react";
import { AsInProps, AsOutProps, RefOfType } from "./types";
export declare const as: <DefaultType extends ElementType<any, keyof import("react").JSX.IntrinsicElements>, ExtraProps = object>(fc: (props: AsInProps<DefaultType, ExtraProps>, ref: RefOfType<DefaultType>) => ReactElement | null) => <T extends ElementType<any, keyof import("react").JSX.IntrinsicElements> = DefaultType>(props: AsOutProps<T, ExtraProps>) => ReactElement<unknown, string | import("react").JSXElementConstructor<any>> | null;
