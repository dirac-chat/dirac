import { RecipeVariants } from "@vanilla-extract/recipes";
declare const avatarSize: `var(--${string})`;
export declare const Avatar: import("@vanilla-extract/recipes").RuntimeFn<{
    size: {
        "200": {
            vars: {
                [avatarSize]: string;
            };
        };
        "300": {
            vars: {
                [avatarSize]: string;
            };
        };
        "400": {
            vars: {
                [avatarSize]: string;
            };
        };
        "500": {
            vars: {
                [avatarSize]: string;
            };
        };
    };
    radii: {
        "400": string;
        Inherit: string;
        "0": string;
        "300": string;
        "500": string;
        Pill: string;
    };
}>;
export type AvatarVariants = RecipeVariants<typeof Avatar>;
export declare const AvatarImage: string;
export declare const AvatarFallback: string;
export {};
