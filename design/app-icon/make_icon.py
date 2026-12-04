"""dsign app icon: mint rounded square with a white "D" (same look as termtree's icon).

    python3 design/app-icon/make_icon.py && npx tauri icon design/app-icon/dsign.png -o src-tauri/icons
Needs Pillow and macOS (Avenir Next Heavy for the letter).
"""
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

S = 1024
SS = 2  # supersampling for smooth edges
N = S * SS
BOX = (100 * SS, 100 * SS, 924 * SS, 924 * SS)
RADIUS = 186 * SS
TOP, BOTTOM = (0x6F, 0xF2, 0xC8), (0x16, 0xB8, 0x9A)
SHADOW = (0x04, 0x38, 0x2E)


def rounded_mask() -> Image.Image:
    m = Image.new("L", (N, N), 0)
    ImageDraw.Draw(m).rounded_rectangle(BOX, RADIUS, fill=255)
    return m


def diagonal_gradient() -> Image.Image:
    # x1=0,y1=0 -> x2=1,y2=1 (like the SVG linearGradient)
    small = Image.new("RGB", (256, 256))
    px = small.load()
    for y in range(256):
        for x in range(256):
            t = (x + y) / 510
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM))
    return small.resize((N, N), Image.BILINEAR)


def shadow(mask: Image.Image, dy: int, blur: int, opacity: float) -> Image.Image:
    a = mask.point(lambda v: round(v * opacity))
    a = ImageChops.offset(a, 0, dy * SS).filter(ImageFilter.GaussianBlur(blur * SS))
    layer = Image.new("RGBA", (N, N), SHADOW + (0,))
    layer.putalpha(a)
    return layer


def main() -> None:
    out = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    box = rounded_mask()
    out.alpha_composite(shadow(box, 14, 18, 0.35))

    tile = diagonal_gradient().convert("RGBA")
    tile.putalpha(box)
    out.alpha_composite(tile)

    # Glossy highlight: white 35% at the top fading to 0 at the middle.
    hl = Image.new("L", (1, 256))
    for y in range(256):
        hl.putpixel((0, y), round(255 * 0.35 * max(0.0, 1 - y / 128)))
    hl = hl.resize((N, BOX[3] - BOX[1]))
    hl_full = Image.new("L", (N, N), 0)
    hl_full.paste(hl, (0, BOX[1]))
    hl_layer = Image.new("RGBA", (N, N), (255, 255, 255, 0))
    hl_layer.putalpha(ImageChops.multiply(hl_full, box))
    out.alpha_composite(hl_layer)

    # Letter, optically centred on the tile.
    font = ImageFont.truetype("/System/Library/Fonts/Avenir Next.ttc", 600 * SS, index=8)  # Heavy
    glyph = Image.new("L", (N, N), 0)
    d = ImageDraw.Draw(glyph)
    l, t, r, b = d.textbbox((0, 0), "D", font=font)
    cx, cy = (BOX[0] + BOX[2]) / 2, (BOX[1] + BOX[3]) / 2
    d.text((cx - (l + r) / 2 + 8 * SS, cy - (t + b) / 2), "D", font=font, fill=255)
    out.alpha_composite(shadow(glyph, 8, 10, 0.30))
    white = Image.new("RGBA", (N, N), (255, 255, 255, 0))
    white.putalpha(glyph)
    out.alpha_composite(white)

    dst = Path(__file__).with_name("dsign.png")
    out.resize((S, S), Image.LANCZOS).save(dst)
    print(dst)


if __name__ == "__main__":
    main()
