import React from "react";
export declare const TextArea: React.ForwardRefExoticComponent<Omit<React.AllHTMLAttributes<HTMLTextAreaElement>, "size"> & {
    variant?: "Background" | "Surface" | "SurfaceVariant" | "Primary" | "Secondary" | "Success" | "Warning" | "Critical" | undefined;
    size?: "300" | "400" | "500" | undefined;
    outlined?: boolean | undefined;
    radii?: "0" | "300" | "400" | "500" | "Pill" | "Inherit" | undefined;
    resize?: "None" | "Horizontal" | "Vertical" | "Both" | "Block" | "Inline" | undefined;
} & React.RefAttributes<HTMLTextAreaElement>>;
