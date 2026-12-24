import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const Hover: `var(--${string})`;
declare const Active: `var(--${string})`;
declare const UIBeforeAfterSpace: `var(--${string})`;
export declare const Button: import("@vanilla-extract/recipes").RuntimeFn<{
    size: {
        "300": {
            vars: {
                [UIBeforeAfterSpace]: `var(--${string})`;
            };
            height: string;
            gap: `var(--${string})`;
            padding: `0 var(--${string})`;
        };
        "400": {
            vars: {
                [UIBeforeAfterSpace]: `var(--${string})`;
            };
            height: string;
            gap: `var(--${string})`;
            padding: `0 var(--${string})`;
        };
        "500": {
            vars: {
                [UIBeforeAfterSpace]: `var(--${string})`;
            };
            height: string;
            gap: `var(--${string})`;
            padding: `0 var(--${string})`;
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
        Solid: (string | {
            vars: {
                [Hover]: `var(--${string})`;
                [Active]: `var(--${string})`;
            };
            backgroundColor: `var(--${string})`;
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
        })[];
        Soft: (string | {
            vars: {
                [Hover]: `var(--${string})`;
                [Active]: `var(--${string})`;
            };
            backgroundColor: `var(--${string})`;
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
        })[];
        None: {
            vars: {
                [Hover]: `var(--${string})`;
                [Active]: `var(--${string})`;
            };
            backgroundColor: "inherit";
            color: `var(--${string})`;
            borderColor: `var(--${string})`;
        };
    };
    outlined: {
        true: {
            borderWidth: `var(--${string})`;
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
export type ButtonVariants = RecipeVariants<typeof Button>;
export {};
