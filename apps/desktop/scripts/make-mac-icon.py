#!/usr/bin/env python3
"""Generate the macOS app icon from the full-bleed master.

Why this exists
---------------
macOS does not mask or round app icons. Whatever shape the `.icns` contains is
the shape the Dock draws, so a full-bleed square asset renders as a hard
square tile next to every other app's rounded one, which is exactly what was
reported. Windows applies no mask either, but its convention *is* full-bleed
square artwork, so the same asset is already correct there.

One asset cannot serve both, so this script derives the macOS one from the
Windows/Linux master. Deriving rather than hand-drawing is the point: the two
icons cannot drift apart in colour or proportion.

Geometry
--------
Apple's macOS app-icon grid, as used since Big Sur:

    canvas         1024 x 1024, fully transparent outside the body
    body            824 x  824, centred (a 100 px margin on every side)
    corner radius  185.4 px  (22.5% of the body)

The margin is not padding to taste. It is the room the Dock expects around the
body, and filling it is what makes an icon look oversized beside its
neighbours.

These corners are circular arcs. Apple's own shape is a continuous-curvature
"squircle", which an arc of this radius approximates closely enough that icon
generators standardise on it. It is not pixel-identical to a system icon.

The master's 1 px grey border is dropped. It traces a square, so inside a
rounded body it would either be clipped into four straight fragments or have
to be redrawn along the curve. Neither belongs on an app icon.

Resampling
----------
The body curve is drawn hard-edged at 4x and reduced once with LANCZOS, which
is what antialiases it.

The glyph is handled differently, and deliberately so. The master's glyph is
already antialiased, and that grey ramp is the only sub-pixel edge information
that exists anywhere: the master is a raster and no vector of this logo is in
the repo. So the glyph's alpha is taken from the master's own luminance and
resampled exactly once, straight to its final size. An earlier version of this
script thresholded it to a hard mask first, which discarded the ramp and left
the diagonals visibly stair-stepped.

Usage
-----
    python scripts/make-mac-icon.py

Run from `apps/desktop`. Requires Pillow and numpy. This is a one-off
authoring tool, not part of the build; the generated PNG is committed, so the
build needs neither dependency.
"""

from __future__ import annotations

import sys
from pathlib import Path

try:
    import numpy as np
    from PIL import Image, ImageDraw
except ImportError as exc:  # pragma: no cover - authoring tool
    sys.exit(f"needs Pillow and numpy: {exc}")

# Apple's macOS app-icon grid.
CANVAS = 1024
BODY = 824
CORNER_RADIUS = 185.4

# The body curve is composed at this multiple, then reduced once.
SUPERSAMPLE = 4

# Anything brighter than this in the master is solidly glyph. The master is
# two-tone (tile 20,20,26 and white) plus a 1 px grey border at 86, so this
# sits far from every real value. It is used only to find the glyph's bounding
# box, never to quantise its edges.
GLYPH_THRESHOLD = 200

MASTER = Path("resources/icon.png")
OUTPUT = Path("resources/icon-mac.png")


def glyph_alpha_and_tile(master: Image.Image) -> tuple[Image.Image, tuple[int, int, int]]:
    """The master's glyph as a tight alpha mask, plus its tile colour.

    The alpha keeps the master's antialiasing: luminance is rescaled so the
    tile becomes fully transparent and the glyph fully opaque, and the values
    in between -- the master's own edge ramp -- survive as partial alpha.

    Cropping to the glyph's bounding box also drops the master's 1 px border,
    which lies outside it.
    """
    grey = np.array(master.convert("L")).astype(float)
    solid = grey > GLYPH_THRESHOLD
    if not solid.any():
        sys.exit(f"{MASTER}: found no glyph brighter than {GLYPH_THRESHOLD}")

    ys, xs = np.where(solid)
    box = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)

    # The tile colour is read from a corner, one pixel in from the border that
    # is being dropped.
    rgb = np.array(master.convert("RGB"))
    tile = (int(rgb[2, 2][0]), int(rgb[2, 2][1]), int(rgb[2, 2][2]))

    tile_luma = float(np.array(Image.new("RGB", (1, 1), tile).convert("L"))[0, 0])
    ramp = (grey - tile_luma) / (255.0 - tile_luma)
    mask = Image.fromarray((np.clip(ramp, 0.0, 1.0) * 255.0).astype("uint8"), mode="L")

    return mask.crop(box), tile


def build(master: Image.Image) -> Image.Image:
    mask, tile = glyph_alpha_and_tile(master)

    scale = SUPERSAMPLE
    big_canvas = CANVAS * scale
    big_body = BODY * scale
    big_margin = (big_canvas - big_body) // 2

    big_mask = Image.new("L", (big_canvas, big_canvas), 0)
    ImageDraw.Draw(big_mask).rounded_rectangle(
        (big_margin, big_margin, big_margin + big_body - 1, big_margin + big_body - 1),
        radius=CORNER_RADIUS * scale,
        fill=255,
    )
    body_mask = big_mask.resize((CANVAS, CANVAS), Image.LANCZOS)

    art = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    art.paste(Image.new("RGBA", (CANVAS, CANVAS), (*tile, 255)), (0, 0), body_mask)

    # The glyph keeps the share of the body it had of the master's canvas, so
    # the logo's proportions are untouched and only its surroundings change.
    glyph_w = round(mask.size[0] / master.size[0] * BODY)
    glyph_h = round(glyph_w * mask.size[1] / mask.size[0])

    glyph = mask.resize((glyph_w, glyph_h), Image.LANCZOS)
    art.paste(
        Image.new("RGBA", (glyph_w, glyph_h), (255, 255, 255, 255)),
        ((CANVAS - glyph_w) // 2, (CANVAS - glyph_h) // 2),
        glyph,
    )

    return art


def main() -> None:
    if not MASTER.exists():
        sys.exit(f"{MASTER} not found -- run this from apps/desktop")

    icon = build(Image.open(MASTER))
    icon.save(OUTPUT, format="PNG")

    corner = icon.getpixel((0, 0))
    centre = icon.getpixel((CANVAS // 2, CANVAS // 2))
    print(f"wrote {OUTPUT} {icon.size[0]}x{icon.size[1]}")
    print(f"  corner alpha {corner[3]} (must be 0), centre alpha {centre[3]} (must be 255)")


if __name__ == "__main__":
    main()
