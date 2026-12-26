"""Independent metadata reader/writer for the tests, built on Pillow.

  pil.py inspect FILE...           print a JSON list describing each file
  pil.py make FILE WIDTH HEIGHT    write an image without metadata
  pil.py make-exif FILE W H        write an image with EXIF (orientation 6, GPS)
  pil.py make-xmp FILE W H XMPFILE write a PNG or WebP with an XMP packet
  pil.py make-icc FILE W H         write an image with an sRGB colour profile
"""
import hashlib
import json
import sys

from PIL import Image, ImageCms, IptcImagePlugin
from PIL.PngImagePlugin import PngInfo


def xmp_of(im):
    if im.format == 'JPEG':
        for marker, data in getattr(im, 'applist', []):
            if marker == 'APP1' and data.startswith(b'http://ns.adobe.com/xap/1.0/\x00'):
                return data.split(b'\x00', 1)[1]
        return None
    if im.format == 'PNG':
        value = im.info.get('XML:com.adobe.xmp')
        return value.encode('utf-8') if isinstance(value, str) else value
    return im.info.get('xmp')


def inspect(path):
    try:
        im = Image.open(path)
        im.load()  # proves the pixels still decode
    except Exception as error:  # noqa: BLE001
        return {'error': str(error)}
    exif = im.getexif()
    raw = im.info.get('exif') or b''
    if raw.startswith(b'Exif\x00\x00'):
        raw = raw[6:]
    sub = exif.get_ifd(0x8769)
    gps = exif.get_ifd(0x8825)
    xmp = xmp_of(im)
    iptc = IptcImagePlugin.getiptcinfo(im) or {}
    icc = im.info.get('icc_profile')

    def shown(value):
        # Pillow hands ASCII tags over as Latin-1 text; the bytes are UTF-8.
        if isinstance(value, str):
            try:
                return value.encode('latin1').decode('utf-8')
            except (UnicodeEncodeError, UnicodeDecodeError):
                return value
        return str(value)

    return {
        'pixels': hashlib.md5(im.tobytes()).hexdigest(),
        'icc': hashlib.md5(icc).hexdigest() if icc else None,
        'iptc': {'%d:%d' % key: (b'|'.join(v) if isinstance(v, list) else v).decode('utf-8', 'replace') for key, v in iptc.items()},
        'format': im.format,
        'mode': im.mode,
        'size': list(im.size),
        'byteOrder': raw[:2].decode('latin1') if raw else None,
        'exifBytes': len(raw),
        'ifd0': {str(k): shown(v) for k, v in exif.items()},
        'exif': {str(k): shown(v) for k, v in sub.items()},
        'gps': {str(k): str(v) for k, v in gps.items()},
        'xmp': xmp.decode('utf-8', 'replace') if xmp else None,
    }


def picture(width, height, alpha=False):
    im = Image.new('RGBA' if alpha else 'RGB', (width, height))
    px = im.load()
    for y in range(height):
        for x in range(width):
            c = ((x * 255) // max(1, width - 1), (y * 255) // max(1, height - 1), (x * 7 + y * 13) % 256)
            px[x, y] = c + ((x * 255) // max(1, width - 1),) if alpha else c
    return im


def main():
    command = sys.argv[1]
    if command == 'inspect':
        print(json.dumps([inspect(p) for p in sys.argv[2:]]))
        return
    path, width, height = sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    im = picture(width, height, alpha=path.endswith('alpha.png'))
    if command == 'make':
        im.save(path, quality=85)
    elif command == 'make-exif':
        exif = Image.Exif()
        exif[0x010F] = 'PillowCam'
        exif[0x0112] = 6
        exif[0x8825] = {1: 'S', 2: (33.0, 51.0, 54.5), 3: 'W', 4: (70.0, 40.0, 1.25)}
        im.save(path, exif=exif.tobytes())
    elif command == 'make-icc':
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        im.save(path, icc_profile=profile)
    elif command == 'make-xmp':
        xmp = open(sys.argv[5], 'rb').read()
        if path.endswith('.png'):
            info = PngInfo()
            info.add_itxt('XML:com.adobe.xmp', xmp.decode('utf-8'))
            im.save(path, pnginfo=info)
        else:
            im.save(path, xmp=xmp)


main()
