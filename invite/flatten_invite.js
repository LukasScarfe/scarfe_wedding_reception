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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-'));
const html = path.join(__dirname, '.flatten-tmp.html');   // beside the images it uses
const shot = path.join(tmp, 'page.png');
try {
  // Lay the page out as in print, and place the photo's dots 1:1 on the pixels.
  fs.writeFileSync(html, fs.readFileSync(path.join(__dirname, 'invite-staples.html'), 'utf8').replace('</style>',
    'body { display: block; min-height: 0; padding: 0; background: none; } .photo { background-origin: border-box; }\n</style>'));
  execFileSync(CHROME, ['--headless', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${path.join(tmp, 'profile')}`,
    `--force-device-scale-factor=${DPI / 96}`, `--window-size=${PAGE[0] * 96},${PAGE[1] * 96}`,
    '--virtual-time-budget=15000', `--screenshot=${shot}`, pathToFileURL(html).href], { stdio: 'ignore', timeout: 90000 });

  // Decode the PNG to plain RGB.
  const png = fs.readFileSync(shot), idat = [];
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20), type = png[25];
  if (w !== W || h !== H || png[24] !== 8 || png[28] || (type !== 2 && type !== 6)) {
    throw new Error(`unexpected screenshot: ${w}x${h}, colour type ${type}`);
  }
  for (let p = 8; p < png.length;) {
    const len = png.readUInt32BE(p);
    if (png.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + len));
    p += len + 12;
  }
  const n = type === 6 ? 4 : 3, stride = w * n, data = zlib.inflateSync(Buffer.concat(idat));
  const rows = Buffer.alloc((w * 3 + 1) * h);   // re-filtered with "Up" to compress well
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
    const out = y * (w * 3 + 1);
    rows[out] = 2;
    for (let x = 0; x < w; x++) {
      for (let k = 0; k < 3; k++) rows[out + 1 + x * 3 + k] = row[x * n + k] - prev[x * n + k];
    }
    prev = row;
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
    [`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8`
      + ` /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${w} >>`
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
  console.log(`${out}: ${w}x${h}, ${(size / 1e6).toFixed(1)} MB`);
} finally {
  fs.rmSync(html, { force: true });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* left for the OS to clear */ }
}
