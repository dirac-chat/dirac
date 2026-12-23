import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const BorderWidth: `var(--${string})`;
export declare const Line: import("@vanilla-extract/recipes").RuntimeFn<{
    variant: {
        Inherit: {
            borderColor: "inherit";
        };
        Background: ComplexStyleRule;
        Surface: ComplexStyleRule;
        SurfaceVariant: ComplexStyleRule;
        Primary: ComplexStyleRule;
        Secondary: ComplexStyleRule;
        Success: ComplexStyleRule;
        Warning: ComplexStyleRule;
        Critical: ComplexStyleRule;
    };
    direction: {
        Horizontal: {
            borderBottomWidth: `var(--${string})`;
            height: number;
        };
        Vertical: {
            borderLeftWidth: `var(--${string})`;
            width: number;
            flexDirection: "column";
        };
    };
    size: {
        "300": {
            vars: {
                [BorderWidth]: `var(--${string})`;
            };
        };
        "400": {
            vars: {
                [BorderWidth]: `var(--${string})`;
            };
        };
        "500": {
            vars: {
                [BorderWidth]: `var(--${string})`;
            };
        };
        "600": {
            vars: {
                [BorderWidth]: `var(--${string})`;
            };
        };
        "700": {
            vars: {
                [BorderWidth]: `var(--${string})`;
            };
        };
    };
}>;
export type LineVariants = RecipeVariants<typeof Line>;
export {};
