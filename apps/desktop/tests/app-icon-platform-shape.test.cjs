const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

/**
 * The app icon has to be a different shape on each platform.
 *
 * Neither macOS nor Windows masks or rounds an app icon: the shape in the
 * `.icns` or `.ico` is the shape you get. Their conventions are opposite,
 * though. macOS expects the artwork inset into a rounded body with
 * transparent margins, so a full-bleed square renders as a hard square tile
 * in the Dock beside every other app's rounded one -- which is what was
 * reported. Windows expects square, edge-to-edge artwork.
 *
 * One asset cannot satisfy both, and for a while one asset was used for both.
 * These tests pin each platform's shape so that "fixing" one by rounding or
 * un-rounding the shared master silently breaks the other.
 *
 * PNG decoding here is deliberately dependency-free (node's own zlib), so this
 * runs without an install.
 */

const desktopRoot = path.join(__dirname, '..');

// Apple's macOS app-icon grid: an 824 body centred in a 1024 canvas.
const MAC_CANVAS = 1024;
const MAC_BODY = 824;
const MAC_MARGIN = (MAC_CANVAS - MAC_BODY) / 2; // 100
// The body's antialiased edge spills a pixel or so into the margin.
const MARGIN_TOLERANCE = 4;

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode an 8-bit, non-interlaced RGB or RGBA PNG. */
function decodePng(file) {
  const buf = readFileSync(file);
  assert.equal(
    buf.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    `${file} is not a PNG`,
  );

  let header;
  const idat = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + length;
  }

  assert.ok(header, `${file} has no IHDR`);
  assert.equal(header.bitDepth, 8, `${file}: only 8-bit PNGs are decoded here`);
  assert.equal(header.interlace, 0, `${file}: interlaced PNGs are not decoded here`);
  assert.ok(
    header.colorType === 2 || header.colorType === 6,
    `${file}: expected RGB or RGBA, got colour type ${header.colorType}`,
  );

  const channels = header.colorType === 6 ? 4 : 3;
  const stride = header.width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(header.height * stride);

  let read = 0;
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[read];
    read += 1;
    const row = raw.subarray(read, read + stride);
    read += stride;

    const start = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? pixels[start + i - channels] : 0;
      const up = y > 0 ? pixels[start - stride + i] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[start - stride + i - channels] : 0;
      const x = row[i];
      let value;
      switch (filter) {
        case 0: value = x; break;
        case 1: value = x + left; break;
        case 2: value = x + up; break;
        case 3: value = x + ((left + up) >> 1); break;
        case 4: value = x + paeth(left, up, upLeft); break;
        default: throw new Error(`${file}: unknown row filter ${filter}`);
      }
      pixels[start + i] = value & 0xff;
    }
  }

  return {
    ...header,
    channels,
    /** Alpha is 255 for an RGB image, which has no transparency to report. */
    at(x, y) {
      const at = y * stride + x * channels;
      return {
        r: pixels[at],
        g: pixels[at + 1],
        b: pixels[at + 2],
        a: channels === 4 ? pixels[at + 3] : 255,
      };
    },
  };
}

function icon(name) {
  return decodePng(path.join(desktopRoot, 'resources', name));
}

test('the macOS icon is inset into Apple’s icon grid, not full-bleed', () => {
  const mac = icon('icon-mac.png');

  assert.equal(mac.width, MAC_CANVAS);
  assert.equal(mac.height, MAC_CANVAS);
  // Without an alpha channel there can be no transparent margin at all.
  assert.equal(mac.channels, 4, 'the macOS icon needs an alpha channel');

  // Every corner clear: this is the assertion a full-bleed asset fails.
  for (const [x, y] of [
    [0, 0],
    [MAC_CANVAS - 1, 0],
    [0, MAC_CANVAS - 1],
    [MAC_CANVAS - 1, MAC_CANVAS - 1],
  ]) {
    assert.equal(mac.at(x, y).a, 0, `corner ${x},${y} must be transparent`);
  }

  // ...and the middle is not, so we have a body rather than an empty canvas.
  assert.equal(mac.at(MAC_CANVAS / 2, MAC_CANVAS / 2).a, 255);
});

test('the macOS icon leaves the margin the Dock expects', () => {
  const mac = icon('icon-mac.png');
  const middle = MAC_CANVAS / 2;

  // Scan in from each edge along the centre lines to find the body.
  const opaque = (x, y) => mac.at(x, y).a > 8;

  let left = 0;
  while (left < MAC_CANVAS && !opaque(left, middle)) left += 1;
  let right = MAC_CANVAS - 1;
  while (right >= 0 && !opaque(right, middle)) right -= 1;
  let top = 0;
  while (top < MAC_CANVAS && !opaque(middle, top)) top += 1;
  let bottom = MAC_CANVAS - 1;
  while (bottom >= 0 && !opaque(middle, bottom)) bottom -= 1;

  // Filling the margin is what makes an icon look oversized next to its
  // neighbours, so the inset is checked rather than merely assumed non-zero.
  for (const [edge, name] of [
    [left, 'left'],
    [MAC_CANVAS - 1 - right, 'right'],
    [top, 'top'],
    [MAC_CANVAS - 1 - bottom, 'bottom'],
  ]) {
    assert.ok(
      Math.abs(edge - MAC_MARGIN) <= MARGIN_TOLERANCE,
      `${name} margin is ${edge}px, expected about ${MAC_MARGIN}px`,
    );
  }
});

test('the Windows icon stays full-bleed', () => {
  const win = icon('icon.png');

  // Windows draws the icon as given and its convention is edge-to-edge, so
  // rounding this one to match macOS would be a regression, not a fix.
  for (const [x, y] of [
    [0, 0],
    [win.width - 1, 0],
    [0, win.height - 1],
    [win.width - 1, win.height - 1],
  ]) {
    assert.equal(win.at(x, y).a, 255, `corner ${x},${y} must stay opaque`);
  }
});

test('the macOS icon is not swallowed by the resources gitignore', () => {
  // `resources/` is a build-time staging directory: `.gitignore` excludes
  // `resources/**` and re-admits committed assets one by one. A new asset
  // dropped in there is therefore invisible to git by default, and the macOS
  // build would fail on a fresh clone with the icon simply absent.
  const ignore = readFileSync(path.join(desktopRoot, '.gitignore'), 'utf8');

  assert.match(
    ignore,
    /^!resources\/icon-mac\.png$/m,
    'resources/icon-mac.png must be re-admitted in .gitignore or it never ships',
  );
});
