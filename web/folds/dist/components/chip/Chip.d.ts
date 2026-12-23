import React, { ReactNode } from "react";
type ChipProps = {
    before?: ReactNode;
    after?: ReactNode;
};
export declare const Chip: <T extends React.ElementType = "button">(props: import("..").AsOutProps<T, ChipProps & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    size?: "400" | "500" | undefined;
    fill?: "Soft" | "None" | undefined;
    outlined?: boolean | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
}>) => ReturnType<(props: import("..").AsInProps<"button", ChipProps & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    size?: "400" | "500" | undefined;
    fill?: "Soft" | "None" | undefined;
    outlined?: boolean | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
}>, ref: React.Ref<HTMLButtonElement> | undefined) => React.ReactElement | null>;
export {};
