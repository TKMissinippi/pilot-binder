# Makes the scanner and copier test scans in this folder (server/test/scanners.test.ts). Made-up content only.
# Each file is three pages: a section separator sheet (pilot 7, section 3), a made-up medical certificate, then a
# document break sheet. The sheets are the real printed ones (sheets.pdf, from make-sheets.ts), turned into pictures
# the way each scanner or copier would store them. old-design-*.pdf use the sheets as printed before December 2026
# (sheets-old.pdf), so sheets already printed on paper stay tested.
#   python3 make.py   (Pillow with JPEG 2000 support, and pdftoppm)
import io, os, struct, zlib, math, sys, subprocess, tempfile
from PIL import Image, ImageDraw, ImageFont, ImageOps, TiffImagePlugin
TiffImagePlugin.STRIP_SIZE = 1 << 30
HERE = os.path.dirname(os.path.abspath(__file__)); OUT = HERE
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
FONTB = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
def F(px, b=False): return ImageFont.truetype(FONTB if b else FONT, px)

_cache = {}
def printed(pdf, page, W, H):  # page 2 (section) or 3 (break) of a sheets PDF as a WxH greyscale scan
    key = (pdf, page, W, H)
    if key not in _cache:
        dpi = W / 8.5
        with tempfile.TemporaryDirectory() as t:
            subprocess.run(['pdftoppm', '-gray', '-png', '-r', '%.3f' % dpi, '-f', str(page), '-l', str(page), os.path.join(HERE, pdf), t + '/p'], check=True)
            im = Image.open(t + '/' + os.listdir(t)[0]).convert('L')
        page_im = Image.new('L', (W, H), 255)
        page_im.paste(im.resize((W, int(W * 11 / 8.5))), (0, 0))  # on A4 the letter sheet sits at the top
        _cache[key] = page_im
    return _cache[key].copy()
SHEETS = 'sheets.pdf'
def sep_sheet(W, H): return printed(SHEETS, 2, W, H)
def break_sheet(W, H): return printed(SHEETS, 3, W, H)
def doc_page(W, H, landscape=False):
    if landscape: W, H = H, W
    im = Image.new('L', (W, H), 255); d = ImageDraw.Draw(im); s = W / (11 if landscape else 8.5)
    d.rectangle((0.5*s, 0.5*s, W-0.5*s, H-0.5*s), outline=0, width=max(2, int(s/40)))
    d.text((1*s, 1*s), 'MEDICAL CERTIFICATE', fill=0, font=F(int(0.42*s), True))
    lines = ['Transport Canada Civil Aviation', 'Category 1 Medical Certificate', 'Holder: Morgan Testpilot',
             'Date of examination: 2026-03-14', 'Expiry date: 2027-03-31', 'Licence number 123456', 'Issued by the Demo Medical Clinic']
    for i, t in enumerate(lines): d.text((1*s, (1.9 + i*0.55)*s), t, fill=0, font=F(int(0.22*s)))
    return im

# ---------- PDF writer ----------
class Pdf:
    def __init__(s): s.objs = []; s.pages = []
    def add(s, b): s.objs.append(b); return len(s.objs)
    def stream(s, d, data): return s.add(b'<< ' + d + b' /Length %d >>\nstream\n' % len(data) + data + b'\nendstream')
    def page(s, w, h, xobjs, content, extra=b''):
        res = b' '.join(b'/%s %d 0 R' % (k.encode(), v) for k, v in xobjs.items())
        c = s.stream(b'', content.encode())
        s.pages.append((w, h, res, c, extra))
    def save(s, path):
        kids = []
        pages_id = len(s.objs) + 1 + len(s.pages)
        for (w, h, res, c, extra) in s.pages:
            kids.append(s.add(b'<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %s %s] /Resources << /XObject << %s >> >> /Contents %d 0 R %s >>' % (pages_id, str(w).encode(), str(h).encode(), res, c, extra)))
        assert s.add(b'<< /Type /Pages /Kids [%s] /Count %d >>' % (b' '.join(b'%d 0 R' % k for k in kids), len(kids))) == pages_id
        root = s.add(b'<< /Type /Catalog /Pages %d 0 R >>' % pages_id)
        out = b'%PDF-1.6\n%\xe2\xe3\xcf\xd3\n'; xref = []
        for i, o in enumerate(s.objs): xref.append(len(out)); out += b'%d 0 obj\n' % (i+1) + o + b'\nendobj\n'
        x = len(out)
        out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(s.objs)+1) + b''.join(b'%010d 00000 n \n' % p for p in xref)
        out += b'trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(s.objs)+1, root, x)
        open(path, 'wb').write(out)

def jpeg(im, q=40, **kw): b = io.BytesIO(); im.save(b, 'JPEG', quality=q, **kw); return b.getvalue()
def jp2(im): b = io.BytesIO(); im.save(b, 'JPEG2000', quality_mode='rates', quality_layers=[60]); return b.getvalue()
def g4(bw):  # bw: mode '1'; returns G4 data where coded "black" = our ink
    b = io.BytesIO(); ImageOps.invert(bw.convert('L')).convert('1').save(b, 'TIFF', compression='group4'); raw = b.getvalue()
    t = Image.open(io.BytesIO(raw)); o = t.tag_v2[273]; c = t.tag_v2[279]; assert len(o) == 1
    return raw[o[0]:o[0]+c[0]]
def jbig2(bw):
    W, H = bw.size
    seg = lambda n, t, d: struct.pack('>IBBBI', n, t, 0, 1, len(d)) + d
    return seg(0, 48, struct.pack('>IIIIBH', W, H, 0, 0, 0, 0)) + seg(1, 38, struct.pack('>IIIIB', W, H, 0, 0, 0) + bytes([1]) + g4(bw)) + seg(2, 49, b'')
def packbits(im, bpc):
    W, H = im.size; px = im.tobytes()
    if bpc == 8: return px
    per = 8 // bpc; rows = []
    for y in range(H):
        r = px[y*W:(y+1)*W]; out = bytearray((W*bpc+7)//8)
        for x, v in enumerate(r): out[x//per] |= (v >> (8-bpc)) << (8 - bpc*(x % per + 1))
        rows.append(bytes(out))
    return b''.join(rows)
def bits1(bw, ink_is_1=False):  # mode '1' -> packed rows, 1 = white unless ink_is_1
    W, H = bw.size; rb = (W+7)//8; out = bytearray(rb*H); px = bw.convert('L').tobytes()
    for y in range(H):
        for x in range(W):
            white = px[y*W+x] > 127
            if white != ink_is_1: out[y*rb + (x >> 3)] |= 0x80 >> (x & 7)
    return bytes(out)

def img_xobj(pdf, im, kind, W=None, H=None):
    W, H = im.size
    base = b'/Type /XObject /Subtype /Image /Width %d /Height %d ' % (W, H)
    if kind == 'jpeg-gray': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', jpeg(im.convert('L')))
    if kind == 'jpeg-rgb': return pdf.stream(base + b'/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg(im.convert('RGB')))
    if kind == 'jpeg-cmyk': return pdf.stream(base + b'/ColorSpace /DeviceCMYK /BitsPerComponent 8 /Decode [1 0 1 0 1 0 1 0] /Filter /DCTDecode', jpeg(im.convert('CMYK')))  # Pillow writes Adobe (inverted) CMYK
    if kind == 'jpeg-icc-gray':
        icc = pdf.stream(b'/N 1 /Alternate /DeviceGray', b'')
        return pdf.stream(base + b'/ColorSpace [/ICCBased %d 0 R] /BitsPerComponent 8 /Filter /DCTDecode' % icc, jpeg(im.convert('L')))
    if kind == 'jpeg-decode-inv': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 8 /Decode [1 0] /Filter /DCTDecode', jpeg(ImageOps.invert(im.convert('L'))))
    if kind == 'jpx-gray': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode', jp2(im.convert('L')))
    if kind == 'jpx-rgb': return pdf.stream(base + b'/Filter /JPXDecode', jp2(im.convert('RGB')))
    if kind == 'flate-gray8': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode', zlib.compress(packbits(im.convert('L'), 8)))
    if kind == 'flate-gray4': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 4 /Filter /FlateDecode', zlib.compress(packbits(im.convert('L'), 4)))
    if kind == 'gray16':
        return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 16 /Filter /FlateDecode', zlib.compress(b''.join(bytes([v, 0]) for v in im.convert('L').tobytes())))
    if kind == 'indexed':
        pal = bytes(sum(([i*17]*3 for i in range(16)), []))
        return pdf.stream(base + b'/ColorSpace [/Indexed /DeviceRGB 15 <' + pal.hex().encode() + b'>] /BitsPerComponent 4 /Filter /FlateDecode', zlib.compress(packbits(im.convert('L'), 4)))
    if kind == 'flate-1bit': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode', zlib.compress(bits1(im.convert('1'))))
    if kind == 'ccitt': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns %d /Rows %d /BlackIs1 false >>' % (W, H), g4(im.convert('1')))
    if kind == 'jbig2': return pdf.stream(base + b'/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /JBIG2Decode', jbig2(im.convert('1')))
    raise Exception(kind)

LETTER = (612, 792)
def full(pdf, page_img, kind, size=LETTER, extra=b''):
    x = img_xobj(pdf, page_img, kind)
    pdf.page(size[0], size[1], {'Im0': x}, f'q {size[0]} 0 0 {size[1]} 0 0 cm /Im0 Do Q', extra)

def simple(name, kind, dpi=200):
    pdf = Pdf(); W, H = int(8.5*dpi), int(11*dpi)
    full(pdf, sep_sheet(W, H), kind); full(pdf, doc_page(W, H), kind); full(pdf, break_sheet(W, H), kind); pdf.save(f'{OUT}/{name}.pdf')

for k in ['jpeg-gray', 'jpeg-rgb', 'jpeg-cmyk', 'jpeg-icc-gray', 'jpeg-decode-inv', 'jpx-gray', 'jpx-rgb', 'flate-gray8', 'flate-gray4', 'gray16', 'indexed', 'flate-1bit', 'ccitt', 'jbig2']:
    simple(k, k, 300 if k in ('ccitt', 'jbig2', 'flate-1bit') else 150)
simple('low-dpi-100-jpeg', 'jpeg-gray', 100)
simple('high-dpi-600-ccitt', 'ccitt', 600)

def soften(im):  # a scanned background: light grey paper
    return im.point(lambda v: 232 if v > 127 else v)

# Layered (MRC) pages, three ways copiers write them.
def mrc(name, style):
    pdf = Pdf()
    for make in (sep_sheet, doc_page, break_sheet):
        hi = make(1700, 2200); lo = Image.new('L', (850, 1100), 232)  # background: paper, text taken out
        ld = ImageDraw.Draw(lo); [ld.ellipse((20, cy-15, 50, cy+15), fill=40) for cy in (150, 550, 950)]  # punched holes
        bg = pdf.stream(b'/Type /XObject /Subtype /Image /Width 850 /Height 1100 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', jpeg(lo, 40))
        bw = hi.convert('1'); W, H = bw.size
        if style == 'stencil-mask':   # ink picture with an explicit /Mask (JBIG2): the format in the real copier scan
            mk = pdf.stream(b'/Type /XObject /Subtype /Image /Width %d /Height %d /ImageMask true /BitsPerComponent 1 /Filter /JBIG2Decode' % (W, H), jbig2(bw))
            fg = pdf.stream(b'/Type /XObject /Subtype /Image /Width 85 /Height 110 /ColorSpace /DeviceGray /BitsPerComponent 8 /Mask %d 0 R /Filter /DCTDecode' % mk, jpeg(Image.new('L', (85, 110), 15)))
            # the ink picture is coarse (one colour); its mask is the full-resolution text shape
            
            pdf.page(612, 792, {'Bg': bg, 'Fg': fg}, 'q 612 0 0 792 0 0 cm /Bg Do Q q 612 0 0 792 0 0 cm /Fg Do Q')
        elif style == 'smask':        # ink picture with a soft mask (alpha)
            sm = pdf.stream(b'/Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode' % (W, H), zlib.compress(ImageOps.invert(hi).tobytes()))
            fg = pdf.stream(b'/Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceGray /BitsPerComponent 8 /SMask %d 0 R /Filter /FlateDecode' % (W, H, sm), zlib.compress(bytes([10]) * (W*H)))
            pdf.page(612, 792, {'Bg': bg, 'Fg': fg}, 'q 612 0 0 792 0 0 cm /Bg Do Q q 612 0 0 792 0 0 cm /Fg Do Q')
        elif style == 'imagemask':    # text as a stencil filled with black (no ink picture at all)
            mk = pdf.stream(b'/Type /XObject /Subtype /Image /Width %d /Height %d /ImageMask true /BitsPerComponent 1 /Decode [1 0] /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns %d /Rows %d /BlackIs1 true >>' % (W, H, W, H), g4(bw))
            pdf.page(612, 792, {'Bg': bg, 'Fg': mk}, 'q 612 0 0 792 0 0 cm /Bg Do Q q 0.05 g 612 0 0 792 0 0 cm /Fg Do Q')
    pdf.save(f'{OUT}/{name}.pdf')
mrc('mrc-jbig2-stencil-mask', 'stencil-mask')
mrc('mrc-soft-mask', 'smask')
mrc('mrc-imagemask-fill', 'imagemask')

# A page stored as horizontal strips (some scanner drivers do this).
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet):
    im = make(1275, 1650); xs = {}; c = ''
    for i in range(8):
        strip = im.crop((0, i*im.height//8, im.width, (i+1)*im.height//8)); xs[f'S{i}'] = img_xobj(pdf, strip, 'jpeg-gray')
        c += f'q 612 0 0 99 0 {792 - (i+1)*99} cm /S{i} Do Q '
    pdf.page(612, 792, xs, c)
pdf.save(OUT + '/strips-8.pdf')

# /Rotate 90: the scan is stored landscape and the page says to turn it.
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet):
    im = make(1275, 1650).rotate(90, expand=True)  # stored sideways
    x = img_xobj(pdf, im, 'jpeg-gray'); pdf.page(792, 612, {'Im0': x}, 'q 792 0 0 612 0 0 cm /Im0 Do Q', b'/Rotate 90')
pdf.save(OUT + '/page-rotate.pdf')

# Fed upside down.
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet): full(pdf, make(1275, 1650).rotate(180), 'jpeg-gray')
pdf.save(OUT + '/upside-down.pdf')

# A landscape certificate scanned on a portrait page (no /Rotate): read sideways.
pdf = Pdf()
full(pdf, sep_sheet(1275, 1650), 'jpeg-gray')
full(pdf, doc_page(1275, 1650, landscape=True).rotate(90, expand=True), 'jpeg-gray')
full(pdf, break_sheet(1275, 1650), 'jpeg-gray')
pdf.save(OUT + '/sideways-certificate.pdf')

# Skewed 3 degrees (fed crooked).
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet): full(pdf, make(1275, 1650).rotate(3, fillcolor=255), 'jpeg-gray')
pdf.save(OUT + '/skewed-3deg.pdf')

# Mixed sizes: A4 separator, legal document.
pdf = Pdf()
full(pdf, sep_sheet(1240, 1754), 'jpeg-gray', (595, 842)); full(pdf, doc_page(1275, 2100), 'jpeg-gray', (612, 1008)); full(pdf, break_sheet(1240, 1754), 'jpeg-gray', (595, 842))
pdf.save(OUT + '/mixed-a4-legal.pdf')

# Phone scanner app: colour photo, warm off-white paper, shading, slight perspective, ~130 dpi.
def phone(im):
    W, H = im.size
    rgb = Image.merge('RGB', [im.point(lambda v: v*0.85 + 25), im.point(lambda v: v*0.83 + 22), im.point(lambda v: v*0.75 + 20)])
    shade = Image.linear_gradient('L').resize((W, H)).point(lambda v: 255 - v//6)
    rgb = Image.composite(rgb, Image.new('RGB', (W, H), (0, 0, 0)), shade)
    return rgb.transform((W, H), Image.PERSPECTIVE, (1.02, 0.015, -20, 0.01, 1.02, -15, 0.00001, 0.00001), fillcolor=(60, 60, 60))
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet): full(pdf, phone(make(1105, 1430)), 'jpeg-rgb')
pdf.save(OUT + '/phone-scanner-app.pdf')

# The sheets as printed before December 2026, through the hardest of the above.
SHEETS = 'sheets-old.pdf'
simple('old-design-jpeg-gray', 'jpeg-gray'); simple('old-design-low-dpi-100-jpeg', 'jpeg-gray', 100); simple('old-design-ccitt', 'ccitt', 300)
mrc('old-design-mrc-jbig2-stencil-mask', 'stencil-mask')
pdf = Pdf()
for make in (sep_sheet, doc_page, break_sheet): full(pdf, phone(make(1105, 1430)), 'jpeg-rgb')
pdf.save(OUT + '/old-design-phone-scanner-app.pdf')
print('ok')
