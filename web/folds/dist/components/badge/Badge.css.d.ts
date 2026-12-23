import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
export declare const Badge: import("@vanilla-extract/recipes").RuntimeFn<{
    size: {
        "500": {
            height: string;
            minWidth: string;
            padding: `0 var(--${string})`;
        };
        "400": {
            height: string;
            minWidth: string;
        };
        "300": {
            height: string;
            minWidth: string;
        };
        "200": {
            height: string;
            minWidth: string;
        };
    };
    variant: {
        Primary: ComplexStyleRule;
        Secondary: ComplexStyleRule;
        Success: ComplexStyleRule;
        Warning: ComplexStyleRule;
        Critical: ComplexStyleRule;
    };
    fill: {
        Solid: {
            backgroundColor: `var(--${string})`;
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
            outlineColor: `var(--${string})`;
        };
        Soft: {
            backgroundColor: `var(--${string})`;
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
            outlineColor: `var(--${string})`;
        };
        None: {
            backgroundColor: "inherit";
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
            outlineColor: `var(--${string})`;
        };
    };
    outlined: {
        true: {
            outlineWidth: `var(--${string})`;
            outlineStyle: "solid";
        };
    };
    radii: {
        Inherit: string;
        "0": string;
        "300": string;
        "400": string;
        "500": string;
        Pill: string;
    };
}>;
export type BadgeVariants = RecipeVariants<typeof Badge>;
