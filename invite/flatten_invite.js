#!/usr/bin/env node
/* Flattens invite-staples.html into invite-staples-flat.pdf: one opaque 600 dpi
   image, so a print shop has no transparency or fonts to get wrong. The page is
   5.25 x 7.25 in, with the 5 x 7 in cut marked as the PDF's TrimBox.
     node invite/flatten_invite.js [path to chrome]
*/
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const CHROME = process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const DPI = 600, PAGE = [5.25, 7.25], BLEED = 0.125;
const W = PAGE[0] * DPI, H = PAGE[1] * DPI;
const SPARE = 8;   // CSS px of magenta around the page, cropped off below

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-'));
const html = path.join(__dirname, '.flatten-tmp.html');   // beside the images it uses
const shot = path.join(tmp, 'page.png');
try {
  // Lay the page out as in print, and place the photo's dots 1:1 on the pixels. Chrome can
  // shift the page a few pixels, so it sits on magenta and is cropped to where it really is.
  fs.writeFileSync(html, fs.readFileSync(path.join(__dirname, 'invite-staples.html'), 'utf8').replace('</style>',
    `html { background: #f0f; } body { display: block; min-height: 0; padding: ${SPARE}px; background: none; } .photo { background-origin: border-box; }\n</style>`));
  execFileSync(CHROME, ['--headless', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(tmp, 'profile')}`,
    `--force-device-scale-factor=${DPI / 96}`, `--window-size=${PAGE[0] * 96 + 2 * SPARE},${PAGE[1] * 96 + 2 * SPARE}`,
    '--virtual-time-budget=15000', `--screenshot=${shot}`, pathToFileURL(html).href], { stdio: 'ignore', timeout: 90000 });

  // Decode the PNG to plain RGB.
  const png = fs.readFileSync(shot), idat = [];
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20), type = png[25];
  if (w < W || h < H || png[24] !== 8 || png[28] || (type !== 2 && type !== 6)) {
    throw new Error(`unexpected screenshot: ${w}x${h}, colour type ${type}`);
  }
  for (let p = 8; p < png.length;) {
    const len = png.readUInt32BE(p);
    if (png.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + len));
    p += len + 12;
  }
  const n = type === 6 ? 4 : 3, stride = w * n, data = zlib.inflateSync(Buffer.concat(idat));
  const decoded = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const start = y * (stride + 1), filter = data[start], row = data.subarray(start + 1, start + 1 + stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= n ? row[i - n] : 0, b = prev[i], c = i >= n ? prev[i - n] : 0;
      if (filter === 1) row[i] += a;
      else if (filter === 2) row[i] += b;
      else if (filter === 3) row[i] += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    }
    decoded.push(row);
    prev = row;
  }

  // Find the page on the magenta, and insist that all four of its edges are paper.
  const isPaper = (x, y) => {
    const [r, g, b] = decoded[y].subarray(x * n, x * n + 3);
    return r > 150 && r < 250 && g > 150 && g < 250 && b > 130 && b < r;
  };
  let left = 0, top = 0;
  while (left < w && !isPaper(left, h >> 1)) left++;
  while (top < h && !isPaper(w >> 1, top)) top++;
  if (left + W > w || top + H > h) throw new Error(`page not fully captured: starts at ${left},${top}`);
  for (let y = 0; y < H; y++) if (!isPaper(left, top + y) || !isPaper(left + W - 1, top + y)) throw new Error(`bad side edge at row ${y}`);
  for (let x = 0; x < W; x++) if (!isPaper(left + x, top) || !isPaper(left + x, top + H - 1)) throw new Error(`bad top or bottom edge at column ${x}`);

  const rows = Buffer.alloc((W * 3 + 1) * H);   // re-filtered with "Up" to compress well
  for (let y = 0; y < H; y++) {
    const out = y * (W * 3 + 1), row = decoded[top + y], above = y ? decoded[top + y - 1] : null;
    rows[out] = 2;
    for (let x = 0; x < W; x++) {
      const p = (left + x) * n;
      for (let k = 0; k < 3; k++) rows[out + 1 + x * 3 + k] = row[p + k] - (above ? above[p + k] : 0);
    }
  }
  const image = zlib.deflateSync(rows, { level: 9 });

  // Write a one-page PDF holding just that image.
  const [pw, ph] = PAGE.map((v) => v * 72), t = BLEED * 72;
  const draw = Buffer.from(`q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`);
  const objects = [
    ['<< /Type /Catalog /Pages 2 0 R >>'],
    ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /BleedBox [0 0 ${pw} ${ph}]`
      + ` /TrimBox [${t} ${t} ${pw - t} ${ph - t}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`],
    [`<< /Length ${draw.length} >>`, draw],
    [`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8`
      + ` /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${W} >>`
      + ` /Length ${image.length} >>`, image],
  ];
  const parts = [], offsets = [];
  let size = 0;
  const add = (b) => { b = Buffer.from(b); parts.push(b); size += b.length; };
  add('%PDF-1.4\n');
  objects.forEach(([dict, stream], i) => {
    offsets.push(size);
    add(`${i + 1} 0 obj\n${dict}\n`);
    if (stream) { add('stream\n'); add(stream); add('\nendstream\n'); }
    add('endobj\n');
  });
  const xref = size;
  add(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = path.join(__dirname, 'invite-staples-flat.pdf');
  fs.writeFileSync(out, Buffer.concat(parts));
  console.log(`${out}: ${W}x${H}, page found at ${left},${top}, ${(size / 1e6).toFixed(1)} MB`);
} finally {
  fs.rmSync(html, { force: true });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* left for the OS to clear */ }
}
