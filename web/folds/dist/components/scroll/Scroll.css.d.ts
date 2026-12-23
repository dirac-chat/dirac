import { ComplexStyleRule } from "@vanilla-extract/css";
import { RecipeVariants } from "@vanilla-extract/recipes";
declare const ScrollTrackColor: `var(--${string})`;
export declare const Scroll: import("@vanilla-extract/recipes").RuntimeFn<{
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
    visibility: {
        Always: {
            scrollbarColor: `var(--${string}) var(--${string})`;
            selectors: {
                "&::-webkit-scrollbar-thumb": {
                    backgroundColor: `var(--${string})`;
                };
                "&::-webkit-scrollbar-track": {
                    backgroundColor: `var(--${string})`;
                };
            };
        };
        Hover: {
            selectors: {
                "&:hover": {
                    scrollbarColor: `var(--${string}) var(--${string})`;
                };
                "&:hover::-webkit-scrollbar-thumb": {
                    backgroundColor: `var(--${string})`;
                };
                "&:hover::-webkit-scrollbar-track": {
                    backgroundColor: `var(--${string})`;
                };
            };
        };
    };
    hideTrack: {
        true: {
            vars: {
                [ScrollTrackColor]: string;
            };
        };
    };
    size: {
        "0": {
            "@supports": {
                "(scrollbar-color: transparent transparent)": {
                    scrollbarWidth: "none";
                };
            };
            selectors: {
                "&::-webkit-scrollbar": {
                    display: "none";
                };
            };
        };
        "300": {
            "@supports": {
                "(scrollbar-color: transparent transparent)": {
                    scrollbarWidth: "thin";
                };
            };
            selectors: {
                "&::-webkit-scrollbar": {
                    width: string;
                    height: string;
                };
                "&::-webkit-scrollbar-thumb, &::-webkit-scrollbar-track": {
                    border: `${string} solid transparent`;
                    backgroundClip: "padding-box";
                };
            };
        };
        "400": {
            "@supports": {
                "(scrollbar-color: transparent transparent)": {
                    scrollbarWidth: "auto";
                };
            };
            selectors: {
                "&::-webkit-scrollbar": {
                    width: string;
                    height: string;
                };
                "&::-webkit-scrollbar-thumb, &::-webkit-scrollbar-track": {
                    border: `${string} solid transparent`;
                    backgroundClip: "padding-box";
                };
            };
        };
    };
    direction: {
        Horizontal: {
            overflowX: "scroll";
        };
        Vertical: {
            overflowY: "auto";
            scrollbarGutter: "stable";
        };
        Both: {
            overflow: "scroll";
        };
    };
}>;
export type ScrollVariants = RecipeVariants<typeof Scroll>;
export {};
