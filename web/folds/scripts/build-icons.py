#!/usr/bin/env python3
"""Generate Dirac's 24-unit icon paths from vendored Phosphor artwork."""

import argparse
import json
import re
from functools import cache
from pathlib import Path

import pathops
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.svgLib.path import parse_path

FOLDS = Path(__file__).resolve().parents[1]
SOURCE = FOLDS / "scripts/phosphor-2.1.1.json"
OUTPUT = FOLDS / "src/components/icon/Icons.tsx"
UNIT = 24 / 256
OUTLINE_GROW = 0.25

# Each key names a Phosphor glyph or a composition:
#   ("badge", base, badge, corner)   base with a small glyph knocked into a corner
#   ("badge-outline", base, badge, corner) same outline in both states
#   ("dot", base)                    base with a small filled dot, top right
#   ("slash", base)                  base crossed out
#   ("inset", base, inner)            a small glyph inside the base
#   ("mirror", name)                 reflect a glyph from right to left
#   ("fill-only", name)              the fill weight for both states
#   ("bold-only", name)              the bold weight for both states
ICONS = {
    "Home": "house",
    "User": "user",
    "UserPlus": "user-plus",
    "Mail": "envelope-simple",
    "MailPlus": ("badge", "envelope-simple", "plus", "br"),
    "Star": "star",
    "PlusCircle": "plus-circle",
    "Explore": "compass",
    "Smile": "smiley",
    "SmilePlus": ("badge", "smiley", "plus", "tr"),
    "Leaf": "leaf",
    "Sticker": "sticker",
    "Delete": "trash",
    "Phone": "phone",
    "PhoneDown": "phone-disconnect",
    "Headphone": "headphones",
    "HeadphoneMute": ("slash", "headphones"),
    "Send": "paper-plane-right",
    "Bell": "bell",
    "BellRing": "bell-ringing",
    "BellPing": ("dot", "bell"),
    "BellMute": "bell-slash",
    "Message": "chat-text",
    "MessageUnread": ("dot", "chat-text"),
    "Setting": "gear-six",
    "Search": "magnifying-glass",
    "Heart": "heart",
    "Play": "play-circle",
    "Pause": "pause-circle",
    "Sun": "sun",
    "Photo": "image",
    "Lock": "lock",
    "Vlc": "traffic-cone",
    "Flag": "flag",
    "Ball": "basketball",
    "Bulb": "lightbulb",
    "Terminal": "terminal-window",
    "Pencil": "pencil-simple",
    "Info": "info",
    "Shield": "shield",
    "ShieldLock": ("inset", "shield", "lock-simple"),
    "ShieldUser": ("inset", "shield", "user"),
    "Cup": "coffee",
    "Pin": "push-pin",
    "VolumeHigh": "speaker-high",
    "VolumeMute": "speaker-x",
    "File": "file",
    "Category": "squares-four",
    "Peace": "peace",
    "Eye": "eye",
    "EyeBlind": "eye-slash",
    "Warning": "warning-circle",
    "Funnel": "funnel",
    "Bookmark": "bookmark-simple",
    "Inbox": "tray",
    "Thread": "chats-circle",
    "ThreadPlus": ("badge", "chats-circle", "plus", "tr"),
    "ThreadUnread": ("dot", "chats-circle"),
    "ThreadReply": ("badge", "chats-circle", "arrow-bend-up-left", "tr"),
    "Monitor": "monitor",
    "ScreenShare": "monitor-arrow-up",
    "Server": "hard-drives",
    "Prohibited": "prohibit",
    "NoEntry": "minus-circle",
    "Mic": "microphone",
    "MicMute": "microphone-slash",
    "VideoCamera": "video-camera",
    "VideoCameraMute": "video-camera-slash",
    "Hash": "hash",
    "HashLock": ("badge", "hash", "lock-simple", "tr"),
    "HashGlobe": ("badge", "hash", "globe-simple", "tr"),
    "HashSearch": ("badge", "hash", "magnifying-glass", "tr"),
    "HashPlus": ("badge", "hash", "plus", "tr"),
    "Space": "circles-four",
    "SpaceLock": ("badge", "circles-four", "lock-simple", "tr"),
    "SpaceGlobe": ("badge", "circles-four", "globe-simple", "tr"),
    "SpaceSearch": ("badge", "circles-four", "magnifying-glass", "tr"),
    "SpacePlus": ("badge", "circles-four", "plus", "tr"),
    "ChevronRight": "caret-right",
    "ChevronLeft": "caret-left",
    "ChevronTop": "caret-up",
    "ChevronBottom": "caret-down",
    "Plus": "plus",
    "Minus": "minus",
    "Cross": "x",
    "VerticalDots": ("bold-only", "dots-three-vertical"),
    "HorizontalDots": ("bold-only", "dots-three"),
    "Check": "check",
    "CheckTwice": "checks",
    "Download": "download-simple",
    "External": "arrow-square-out",
    "Clock": "clock",
    "RecentClock": "clock-counter-clockwise",
    "Power": "power",
    "ReplyArrow": "arrow-bend-up-left",
    "ArrowGoRight": "sign-in",
    "ArrowGoRightPlus": ("badge", "sign-in", "plus", "bl"),
    "ArrowGoRightCross": ("badge", "sign-in", "x", "bl"),
    "ArrowGoLeft": ("mirror", "sign-out"),
    "Markdown": "markdown-logo",
    "Attachment": "paperclip",
    "Alphabet": "text-aa",
    "AlphabetUnderline": "text-a-underline",
    "Text": "text-t",
    "Heading1": "text-h-one",
    "Heading2": "text-h-two",
    "Heading3": "text-h-three",
    "Bold": "text-b",
    "Italic": "text-italic",
    "Underline": "text-underline",
    "Strike": "text-strikethrough",
    "Link": "link-simple",
    "Code": "code",
    "BlockCode": "brackets-curly",
    "BlockQuote": "quotes",
    "OrderList": "list-numbers",
    "UnorderList": "list-bullets",
    "Mention": "at",
    "Filter": "funnel-simple",
    "Sort": "sort-ascending",
    "ArrowUpDown": "arrows-down-up",
    "ArrowRight": "arrow-right",
    "ArrowLeft": "arrow-left",
    "ArrowTop": "arrow-up",
    "ArrowBottom": "arrow-down",
    "ArrowDropRight": ("fill-only", "caret-right"),
    "ArrowDropLeft": ("fill-only", "caret-left"),
    "ArrowDropTop": ("fill-only", "caret-up"),
    "ArrowDropBottom": ("fill-only", "caret-down"),
    "Reload": "arrow-clockwise",
    "Globe": "globe",
    # The rail uses the same search drawings on unselected and selected tiles.
    "MessageSearch": ("badge-outline", "chat-text", "magnifying-glass", "br"),
    "RoomJump": ("badge-outline", "hash", "arrow-right", "br"),
}


# Use a heavier stroke for selected line glyphs so their silhouette stays the same.
BOLD_WHEN_FILLED = {
    "hash", "plus", "minus", "x", "check", "checks", "caret-right", "caret-left",
    "caret-up", "caret-down", "dots-three", "dots-three-vertical", "download-simple",
    "arrow-square-out", "arrow-bend-up-left", "sign-in", "sign-out", "markdown-logo",
    "paperclip", "text-aa", "text-a-underline", "text-t", "text-h-one", "text-h-two",
    "text-h-three", "text-b", "text-italic", "text-underline", "text-strikethrough",
    "link-simple", "code", "brackets-curly", "list-numbers", "list-bullets", "at",
    "funnel-simple", "sort-ascending", "arrows-down-up", "arrow-right", "arrow-left",
    "magnifying-glass",
    "arrow-up", "arrow-down", "arrow-clockwise", "power", "clock-counter-clockwise",
}


def load(name, weight, scale=UNIT, dx=0.0, dy=0.0, *, use_fill=False):
    if weight == "fill" and name in BOLD_WHEN_FILLED and not use_fill:
        weight = "bold"
    path = pathops.Path()
    pen = TransformPen(path.getPen(), (scale, 0, 0, scale, dx, dy))
    for data in source_paths()[f"{weight}/{name}"]:
        parse_path(data, pen)
    path.simplify()
    if weight == "regular":
        # Add a little weight to Phosphor's 1.5-unit regular stroke for small sizes.
        path = grow(path, OUTLINE_GROW)
    return path


@cache
def source_paths():
    return json.loads(SOURCE.read_text(encoding="utf-8"))


class PackageAssets(dict):
    """Reads glyphs from the assets folder of @phosphor-icons/core and
    remembers which ones the catalog uses, to rewrite the vendored file."""

    def __init__(self, assets):
        super().__init__()
        self.assets = assets

    def __missing__(self, key):
        weight, name = key.split("/")
        suffix = "" if weight == "regular" else f"-{weight}"
        svg = (self.assets / weight / f"{name}{suffix}.svg").read_text(encoding="utf-8")
        self[key] = re.findall(r'<path d="([^"]+)"', svg)
        return self[key]


def op(first, second, operation):
    return pathops.op(first, second, operation, fix_winding=True)


def grow(path, width):
    halo = pathops.Path()
    path.draw(halo.getPen())
    halo.stroke(width, pathops.LineCap.ROUND_CAP, pathops.LineJoin.ROUND_JOIN, 4)
    halo.convertConicsToQuads()
    return op(path, halo, pathops.PathOp.UNION)


BADGE = 0.05  # badge glyph scale: about 13 of 24 units
BADGE_GROW = 0.35
BASE_WITH_BADGE = 0.86  # the base glyph next to a badge
CORNERS = {"tr": (12.2, -0.8), "br": (12.2, 12.2), "bl": (-0.8, 12.2)}


# Bases whose corner part the badge replaces rather than cuts into: a space
# with a badge keeps three whole circles instead of a fragment of the fourth.
BADGE_REPLACES = {("circles-four", "tr"): (10.3, -1.0, 25.0, 13.7)}


def rect(x0, y0, x1, y1):
    path = pathops.Path()
    pen = path.getPen()
    pen.moveTo((x0, y0))
    pen.lineTo((x1, y0))
    pen.lineTo((x1, y1))
    pen.lineTo((x0, y1))
    pen.closePath()
    return path


def badge(base, mark, corner, filled):
    weight = "fill" if filled else "regular"
    # The base shrinks away from the badge's corner, so the badge cuts less
    # of it and both stay legible at 16 to 20 pixels.
    shift = 24 * (1 - BASE_WITH_BADGE)
    bx = shift if corner == "bl" else 0.0
    by = shift if corner == "tr" else 0.0
    body = load(base, weight, UNIT * BASE_WITH_BADGE, bx, by)
    if (base, corner) in BADGE_REPLACES:
        body = op(body, rect(*BADGE_REPLACES[base, corner]), pathops.PathOp.DIFFERENCE)
    dx, dy = CORNERS[corner]
    # Phosphor's bold stroke at badge scale is 1.2 units, thinner than the
    # shrunken base beside it (about 1.55): grow it to the same weight.
    small = grow(load(mark, "fill" if filled else "bold", BADGE, dx, dy), BADGE_GROW)
    body = op(body, grow(small, 2.4), pathops.PathOp.DIFFERENCE)
    return op(body, small, pathops.PathOp.UNION)


def dot(base, filled):
    body = load(base, "fill" if filled else "regular")
    spot = pathops.Path()
    pen = spot.getPen()
    parse_path("M22.5,5 a3.5,3.5 0 1,0 -7,0 a3.5,3.5 0 1,0 7,0 Z", pen)
    body = op(body, grow(spot, 3.0), pathops.PathOp.DIFFERENCE)
    return op(body, spot, pathops.PathOp.UNION)


def slash(base, filled):
    body = load(base, "fill" if filled else "regular")
    line = pathops.Path()
    pen = line.getPen()
    pen.moveTo((4.5, 3.75))
    pen.lineTo((19.5, 20.25))
    pen.endPath()
    halo = pathops.Path()
    line.draw(halo.getPen())
    line.stroke(1.5, pathops.LineCap.ROUND_CAP, pathops.LineJoin.ROUND_JOIN, 4)
    halo.stroke(4.5, pathops.LineCap.ROUND_CAP, pathops.LineJoin.ROUND_JOIN, 4)
    line.convertConicsToQuads()
    halo.convertConicsToQuads()
    body = op(body, halo, pathops.PathOp.DIFFERENCE)
    return op(body, line, pathops.PathOp.UNION)


def inset(base, inner, filled):
    scale = 0.04
    dx = 12 - 128 * scale
    dy = 11.6 - 128 * scale
    if filled:
        body = load(base, "fill")
        mark = load(inner, "fill", scale, dx, dy)
        return op(body, mark, pathops.PathOp.DIFFERENCE)
    body = load(base, "regular")
    mark = load(inner, "bold", scale, dx, dy)
    return op(body, mark, pathops.PathOp.UNION)


def draw(spec, filled):
    if isinstance(spec, str):
        return load(spec, "fill" if filled else "regular")
    kind = spec[0]
    if kind == "badge":
        return badge(spec[1], spec[2], spec[3], filled)
    if kind == "badge-outline":
        return badge(spec[1], spec[2], spec[3], False)
    if kind == "dot":
        return dot(spec[1], filled)
    if kind == "slash":
        return slash(spec[1], filled)
    if kind == "inset":
        return inset(spec[1], spec[2], filled)
    if kind == "mirror":
        return load(spec[1], "fill" if filled else "regular").transform(
            scaleX=-1, translateX=24
        )
    if kind == "bold-only":
        return load(spec[1], "bold")
    if kind == "fill-only":
        return load(spec[1], "fill", use_fill=True)
    raise ValueError(spec)


def num(value):
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def to_d(path):
    pen = SVGPathPen(None, ntos=num)
    path.draw(pen)
    return pen.getCommands()


def generate():
    names = list(ICONS)
    out = [
        "// Modified for Dirac: drawings generated by scripts/build-icons.py",
        "// from Phosphor Icons 2.1.1 (MIT, see folds/LICENSE-phosphor).",
        'import React from "react";\n',
    ]
    out.append("export type IconSrc = (filled?: boolean) => React.JSX.Element;")
    out.append("export type IconName =")
    out.append("\n".join(f'  | "{n}"' for n in names) + ";\n")
    out.append("export const Icons: Record<IconName, IconSrc> = {")
    for name in names:
        spec = ICONS[name]
        outline = to_d(draw(spec, False))
        solid = to_d(draw(spec, True))
        if outline == solid:
            out.append(f'  {name}: () => <path d="{outline}" fill="currentColor" />,')
        else:
            out.append(f"  {name}: (filled) =>")
            out.append("    filled ? (")
            out.append(f'      <path d="{solid}" fill="currentColor" />')
            out.append("    ) : (")
            out.append(f'      <path d="{outline}" fill="currentColor" />')
            out.append("    ),")
    out.append("};")
    return "\n".join(out) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check Icons.tsx for stale output")
    parser.add_argument(
        "--vendor",
        metavar="ASSETS",
        type=Path,
        help="Rewrite the vendored glyphs from the assets folder of @phosphor-icons/core 2.1.1",
    )
    args = parser.parse_args()
    if args.vendor:
        assets = PackageAssets(args.vendor)
        source_paths.cache_clear()
        globals()["source_paths"] = lambda: assets
        generate()
        text = json.dumps(dict(sorted(assets.items())), indent=2) + "\n"
        SOURCE.write_text(text, encoding="utf-8")
    generated = generate().encode("utf-8")
    if args.check:
        if OUTPUT.read_bytes() != generated:
            parser.exit(1, "Icons.tsx is stale. Run scripts/build-icons.py to regenerate it.\n")
    else:
        OUTPUT.write_bytes(generated)


if __name__ == "__main__":
    main()
