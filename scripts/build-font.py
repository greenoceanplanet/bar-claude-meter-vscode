"""Bar cells as an icon font: uvx --from fonttools --with brotli python scripts/build-font.py

VS Code draws icons at 16px, so 64 units = 1px: a cell is 8px wide and 12px high.
"""
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

PX = 64
LAP = 16  # runs into the next cell, so no seam shows at fractional zoom


def box(x0=0, y0=0, x1=0, y1=0):
    pen = TTGlyphPen(None)
    if x1 > x0:
        pen.moveTo((x0, y0))
        for p in ((x0, y1), (x1, y1), (x1, y0)):
            pen.lineTo(p)
        pen.closePath()
    return pen.glyph()


CELL, LOW, MID, HIGH = 8 * PX, 2 * PX, 8 * PX, 14 * PX
# name: (code point, advance, outline)
GLYPHS = {
    '.notdef': (None, CELL, box()),
    'full': (0xE001, CELL, box(0, LOW, CELL + LAP, HIGH)),
    'top': (0xE002, CELL, box(0, MID, CELL + LAP, HIGH)),
    'bottom': (0xE003, CELL, box(0, LOW, CELL + LAP, MID)),
    'empty': (0xE004, CELL, box()),
    'end': (0xE005, 4 * PX, box(0, LOW, PX, HIGH)),
}

fb = FontBuilder(16 * PX, isTTF=True)
fb.setupGlyphOrder(list(GLYPHS))
fb.setupCharacterMap({cp: n for n, (cp, _, _) in GLYPHS.items() if cp})
fb.setupGlyf({n: g for n, (_, _, g) in GLYPHS.items()})
fb.setupHorizontalMetrics({n: (w, 0) for n, (_, w, _) in GLYPHS.items()})
fb.setupHorizontalHeader(ascent=16 * PX, descent=0)
fb.setupNameTable({'familyName': 'bar-claude-meter', 'styleName': 'Regular'})
fb.setupOS2(sTypoAscender=16 * PX, sTypoDescender=0, sTypoLineGap=0, usWinAscent=16 * PX, usWinDescent=0)
fb.setupPost()
fb.font.flavor = 'woff2'
fb.save('assets/bar.woff2')
