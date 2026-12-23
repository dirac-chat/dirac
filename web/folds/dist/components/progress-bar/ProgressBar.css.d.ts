import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
export declare const ProgressBar: import("@vanilla-extract/recipes").RuntimeFn<{
    size: {
        "300": {
            height: string;
        };
        "400": {
            height: string;
        };
        "500": {
            height: string;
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
            borderColor: `var(--${string})`;
            color: `var(--${string})`;
        };
        Soft: {
            backgroundColor: `var(--${string})`;
            borderColor: `var(--${string})`;
            color: `var(--${string})`;
        };
        None: {
            backgroundColor: "inherit";
            borderColor: `var(--${string})`;
            color: `var(--${string})`;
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
    outlined: {
        true: {
            borderWidth: `var(--${string})`;
        };
    };
}>;
export type ProgressBarVariant = RecipeVariants<typeof ProgressBar>;
export declare const ProgressBarFill: string;
