import { RecipeVariants } from "@vanilla-extract/recipes";
export declare const Text: import("@vanilla-extract/recipes").RuntimeFn<{
    size: {
        Inherit: {};
        D400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H1: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H2: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H3: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H4: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H5: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        H6: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        T500: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        T400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        T300: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        T200: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        B500: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        B400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        B300: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        L400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
        };
        O400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
            textTransform: "uppercase";
        };
        C400: {
            fontSize: `var(--${string})`;
            lineHeight: `var(--${string})`;
            letterSpacing: `var(--${string})`;
            fontWeight: `var(--${string})`;
            fontStyle: "italic";
        };
    };
    truncate: {
        true: {
            overflow: "hidden";
            whiteSpace: "nowrap";
            textOverflow: "ellipsis";
            unicodeBidi: "plaintext";
            textAlign: ("match-parent" | "-webkit-match-parent")[];
        };
    };
    align: {
        Left: {
            textAlign: "left";
        };
        Center: {
            textAlign: "center";
        };
        Right: {
            textAlign: "right";
        };
        Justify: {
            textAlign: "justify";
        };
    };
    priority: {
        Inherit: {};
        Initial: {
            opacity: number;
        };
        "500": {
            opacity: `var(--${string})`;
        };
        "400": {
            opacity: `var(--${string})`;
        };
        "300": {
            opacity: `var(--${string})`;
        };
    };
}>;
export type TextVariants = RecipeVariants<typeof Text>;
