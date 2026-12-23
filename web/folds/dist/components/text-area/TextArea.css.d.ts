import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const FontSize: `var(--${string})`;
declare const LineHeight: `var(--${string})`;
declare const LetterSpacing: `var(--${string})`;
export declare const TextArea: import("@vanilla-extract/recipes").RuntimeFn<{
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
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})`;
            paddingRight: number;
        };
        "400": {
            vars: {
                [FontSize]: `var(--${string})`;
                [LineHeight]: `var(--${string})`;
                [LetterSpacing]: `var(--${string})`;
            };
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})`;
            paddingRight: number;
        };
        "500": {
            vars: {
                [FontSize]: `var(--${string})`;
                [LineHeight]: `var(--${string})`;
                [LetterSpacing]: `var(--${string})`;
            };
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})`;
            paddingRight: `var(--${string})`;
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
    resize: {
        Vertical: {
            resize: "vertical";
        };
        Horizontal: {
            resize: "horizontal";
        };
        Both: {
            resize: "both";
        };
        None: {
            resize: "none";
        };
        Block: {
            resize: "block";
        };
        Inline: {
            resize: "inline";
        };
    };
}>;
export type TextAreaVariants = RecipeVariants<typeof TextArea>;
export {};
