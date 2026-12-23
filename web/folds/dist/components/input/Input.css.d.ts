import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const FontSize: `var(--${string})`;
declare const LineHeight: `var(--${string})`;
declare const LetterSpacing: `var(--${string})`;
export declare const Input: import("@vanilla-extract/recipes").RuntimeFn<{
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
            vars: {
                [FontSize]: `var(--${string})`;
                [LineHeight]: `var(--${string})`;
                [LetterSpacing]: `var(--${string})`;
            };
            padding: `0 var(--${string})`;
            gap: `var(--${string})`;
            height: string;
        };
        "400": {
            vars: {
                [FontSize]: `var(--${string})`;
                [LineHeight]: `var(--${string})`;
                [LetterSpacing]: `var(--${string})`;
            };
            padding: `0 var(--${string})`;
            gap: `var(--${string})`;
            height: string;
        };
        "500": {
            vars: {
                [FontSize]: `var(--${string})`;
                [LineHeight]: `var(--${string})`;
                [LetterSpacing]: `var(--${string})`;
            };
            padding: `0 var(--${string})`;
            gap: `var(--${string})`;
            height: string;
        };
    };
    outlined: {
        true: {
            boxShadow: `inset 0 0 0 var(--${string}) var(--${string})`;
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
export type InputVariants = RecipeVariants<typeof Input>;
export declare const InputInput: string;
export declare const InputPlaceholderField: string;
export declare const InputPlaceholderInput: string;
export declare const InputPlaceholder: string;
export {};
