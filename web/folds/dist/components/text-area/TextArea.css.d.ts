import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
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
                [x: string]: `var(--${string})` | `var(--${string}, ${string})` | `var(--${string}, ${number})`;
            };
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${number})`;
            paddingRight: number;
        };
        "400": {
            vars: {
                [x: string]: `var(--${string})` | `var(--${string}, ${string})` | `var(--${string}, ${number})`;
            };
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${number})`;
            paddingRight: number;
        };
        "500": {
            vars: {
                [x: string]: `var(--${string})` | `var(--${string}, ${string})` | `var(--${string}, ${number})`;
            };
            minHeight: string;
            padding: `calc((${string} - var(--${string})) / 2) var(--${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${string})) / 2) var(--${string}, ${number})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${string})` | `calc((${string} - var(--${string}, ${number})) / 2) var(--${string}, ${number})`;
            paddingRight: `var(--${string})` | `var(--${string}, ${string})` | `var(--${string}, ${number})`;
        };
    };
    outlined: {
        true: {
            boxShadow: `inset 0 0 0 var(--${string}) var(--${string})` | `inset 0 0 0 var(--${string}) var(--${string}, ${string})` | `inset 0 0 0 var(--${string}) var(--${string}, ${number})` | `inset 0 0 0 var(--${string}, ${string}) var(--${string})` | `inset 0 0 0 var(--${string}, ${string}) var(--${string}, ${string})` | `inset 0 0 0 var(--${string}, ${string}) var(--${string}, ${number})` | `inset 0 0 0 var(--${string}, ${number}) var(--${string})` | `inset 0 0 0 var(--${string}, ${number}) var(--${string}, ${string})` | `inset 0 0 0 var(--${string}, ${number}) var(--${string}, ${number})`;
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
export declare type TextAreaVariants = RecipeVariants<typeof TextArea>;
