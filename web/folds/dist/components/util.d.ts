export interface PositionCSS {
    top?: string;
    right?: string;
    bottom?: string;
    left?: string;
}
export type Position = "Top" | "Right" | "Bottom" | "Left";
export type Align = "Start" | "Center" | "End";
export type RectCords = {
    x: number;
    y: number;
    width: number;
    height: number;
};
export declare const getRelativeFixedPosition: (anchor: RectCords, target: RectCords, position: Position, align: Align, offset: number, alignOffset: number) => PositionCSS;
export declare const percent: (min: number, max: number, value: number) => number;
