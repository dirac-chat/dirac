import React, { ReactNode } from "react";
type MenuItemProps = {
    before?: ReactNode;
    after?: ReactNode;
};
export declare const MenuItem: <T extends React.ElementType = "button">(props: import("..").AsOutProps<T, MenuItemProps & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    fill?: "Soft" | "None" | undefined;
    size?: "300" | "400" | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
}>) => ReturnType<(props: import("..").AsInProps<"button", MenuItemProps & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    fill?: "Soft" | "None" | undefined;
    size?: "300" | "400" | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
}>, ref: React.Ref<HTMLButtonElement> | undefined) => React.ReactElement | null>;
export {};
