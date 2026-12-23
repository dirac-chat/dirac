import React, { ReactNode } from "react";
import * as css from "./Spinner.css";
export declare const Spinner: <T extends React.ElementType = "span">(props: import("..").AsOutProps<T, css.SpinnerVariants>) => ReturnType<(props: import("..").AsInProps<"span", css.SpinnerVariants>, ref: React.Ref<HTMLSpanElement> | undefined) => React.ReactElement | null>;
/** `aria-busy` of a control that shows it is busy with a spinner at one of its sides. */
export declare const busyWith: (...sides: ReactNode[]) => true | undefined;
