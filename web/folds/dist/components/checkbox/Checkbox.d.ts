import React from "react";
export declare const Checkbox: React.ForwardRefExoticComponent<Omit<React.AllHTMLAttributes<HTMLInputElement>, "size" | "children" | "onChange" | "type"> & {
    size?: "100" | "200" | "300" | "400" | "500" | "600" | "Inherit" | "50" | undefined;
    variant?: "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
} & {
    defaultChecked?: boolean;
    checked?: boolean;
} & React.RefAttributes<HTMLInputElement>>;
