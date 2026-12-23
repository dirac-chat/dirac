import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
export declare const Modal: import("@vanilla-extract/recipes").RuntimeFn<{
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
        "300": {
            maxWidth: `var(--${string})`;
            maxHeight: `var(--${string})`;
        };
        "400": {
            maxWidth: `var(--${string})`;
            maxHeight: `var(--${string})`;
        };
        "500": {
            maxWidth: `var(--${string})`;
            maxHeight: `var(--${string})`;
        };
    };
    flexHeight: {
        true: {
            height: "unset";
        };
    };
}>;
export type ModalVariants = RecipeVariants<typeof Modal>;
