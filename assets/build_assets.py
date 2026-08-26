"""Build app/driver store images from the official brand photos in assets/source/,
and the app icon from assets/logo.svg. Driver icons are hand-drawn device glyphs kept
directly under drivers/<id>/assets/icon.svg (not generated here). Run from the app root.

- App images  : assets/source/app-image.png    -> 250x175, 500x350, 1000x700
- Driver images: assets/source/driver-image.png -> 75x75, 500x500, 1000x1000 (white bg)
- App icon     : assets/logo.svg (official mark) -> assets/icon.svg  (transparent, recolored by Homey)
"""
from PIL import Image


def fit(src, w, h, path, bg=None):
    """Resize src to exactly w×h (cover-crop to keep aspect), flatten onto bg if given."""
    img = Image.open(src).convert("RGBA")
    # cover: scale so the image fills w×h, then center-crop
    scale = max(w / img.width, h / img.height)
    img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    left, top = (img.width - w) // 2, (img.height - h) // 2
    img = img.crop((left, top, left + w, top + h))
    if bg is not None:
        flat = Image.new("RGB", (w, h), bg)
        flat.paste(img, (0, 0), img)
        flat.save(path)
    else:
        img.convert("RGB").save(path)


def contain(src, w, h, path, bg=(255, 255, 255), pad=0.06):
    """Fit the whole image inside w×h on a solid background (no crop), with margin."""
    img = Image.open(src).convert("RGBA")
    avail_w, avail_h = w * (1 - 2 * pad), h * (1 - 2 * pad)
    scale = min(avail_w / img.width, avail_h / img.height)
    img = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.LANCZOS)
    flat = Image.new("RGB", (w, h), bg)
    flat.paste(img, ((w - img.width) // 2, (h - img.height) // 2), img)
    flat.save(path)


def write_icon(path):
    with open(path, "w", encoding="utf-8") as f:
        f.write(open("assets/logo.svg", encoding="utf-8").read().replace("__C__", "#000000"))


if __name__ == "__main__":
    write_icon("assets/icon.svg")

    APP = "assets/source/app-image.png"
    fit(APP, 250, 175, "assets/images/small.png")
    fit(APP, 500, 350, "assets/images/large.png")
    fit(APP, 1000, 700, "assets/images/xlarge.png")

    DRV = "assets/source/driver-image.png"
    for base in ("drivers/access-point", "drivers/wifi-client"):
        contain(DRV, 75, 75, f"{base}/assets/images/small.png")
        contain(DRV, 500, 500, f"{base}/assets/images/large.png")
    print("assets built from official brand photos")
