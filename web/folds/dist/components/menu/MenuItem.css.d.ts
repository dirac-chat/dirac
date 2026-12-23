import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const UIBeforeAfterSpace: `var(--${string})`;
export declare const MenuItem: import("@vanilla-extract/recipes").RuntimeFn<{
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
    fill: {
        Soft: {
            backgroundColor: `var(--${string})`;
        };
        None: {
            backgroundColor: "transparent";
        };
    };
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
export type MenuItemVariants = RecipeVariants<typeof MenuItem>;
export {};
