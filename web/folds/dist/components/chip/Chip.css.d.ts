import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const UIBeforeAfterSpace: `var(--${string})`;
export declare const Chip: import("@vanilla-extract/recipes").RuntimeFn<{
    variant: {
        Background: ComplexStyleRule;
        Surface: ComplexStyleRule;
        SurfaceVariant: ComplexStyleRule;
        Primary: ComplexStyleRule;
        Secondary: ComplexStyleRule;
        Success: ComplexStyleRule;
        Warning: ComplexStyleRule;
        Critical: ComplexStyleRule;
    };
    size: {
        "400": {
            vars: {
                [UIBeforeAfterSpace]: `var(--${string})`;
            };
            height: string;
            padding: `0 var(--${string})`;
            gap: `var(--${string})`;
        };
        "500": {
            vars: {
                [UIBeforeAfterSpace]: `var(--${string})`;
            };
            height: string;
            padding: `0 var(--${string})`;
            gap: `var(--${string})`;
        };
    };
    fill: {
        Soft: (string | {
            backgroundColor: `var(--${string})`;
        })[];
        None: {
            backgroundColor: "transparent";
        };
    };
    outlined: {
        true: {
            border: `var(--${string}) solid var(--${string})`;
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
export type ChipVariants = RecipeVariants<typeof Chip>;
export {};
