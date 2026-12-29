#!/usr/bin/env node
/* Newsprint paper grain for invite-hires.html and invite-staples.html (which
   adds bleed), drawn at print resolution.

   invite.html makes its grain with an SVG filter, which Chrome flattens to
   72 dpi when it writes a PDF. This draws the same recipe (feTurbulence,
   fractalNoise, baseFrequency .8, 3 octaves) straight to paper-grain.png.
   No dependencies, and the output is identical every run:
     node invite/make_paper_grain.js
*/
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DPI = 600;                // matches photo-halftone.png
const CARD = [5, 7];            // inches
const BLEED = 0.125;            // inches added to every side for invite-staples.html
const FREQ = 0.8;               // per CSS pixel (1/96 in); lower = coarser grain
const OCTAVES = 3;
const OPACITY = 0.34;           // higher = stronger grain
const INK = [89, 85, 75];       // the filter's linear-light .1 .09 .07, in sRGB
const LEVELS = 16;              // shades from clear to darkest speck (4-bit PNG)

// Perlin noise tables, following the feTurbulence reference code (seed 0).
let seed = 1;
const random = () => {
  seed = 16807 * (seed % 127773) - 2836 * Math.floor(seed / 127773);
  if (seed <= 0) seed += 2147483647;
  return seed;
};
const lattice = new Uint8Array(514);
const grad = new Float64Array(514 * 2);
for (let channel = 0; channel < 4; channel++) {
  for (let i = 0; i < 256; i++) {   // the filter only reads the last channel, alpha
    const gx = ((random() % 512) - 256) / 256, gy = ((random() % 512) - 256) / 256;
    const len = Math.hypot(gx, gy) || 1;
    lattice[i] = i; grad[2 * i] = gx / len; grad[2 * i + 1] = gy / len;
  }
}
for (let i = 255; i > 0; i--) {
  const j = random() % 256;
  [lattice[i], lattice[j]] = [lattice[j], lattice[i]];
}
for (let i = 0; i < 258; i++) {
  lattice[256 + i] = lattice[i];
  grad[2 * (256 + i)] = grad[2 * i]; grad[2 * (256 + i) + 1] = grad[2 * i + 1];
}

function noise(x, y) {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const bx0 = x0 & 255, bx1 = (x0 + 1) & 255, by0 = y0 & 255, by1 = (y0 + 1) & 255;
  const i = lattice[bx0], j = lattice[bx1];
  const dot = (k, dx, dy) => dx * grad[2 * k] + dy * grad[2 * k + 1];
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a0 = dot(lattice[i + by0], fx, fy), a1 = dot(lattice[j + by0], fx - 1, fy);
  const b0 = dot(lattice[i + by1], fx, fy - 1), b1 = dot(lattice[j + by1], fx - 1, fy - 1);
  const a = a0 + sx * (a1 - a0), b = b0 + sx * (b1 - b0);
  return a + sy * (b - a);
}

const MAX = 0.43;               // the filter's alpha is .55 * noise - .12

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = ~0;
  for (const byte of body) {
    crc ^= byte;
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
  }
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(~crc >>> 0, body.length + 4);
  return out;
}

function draw(file, bleed) {
  const edge = bleed * DPI;       // the grain lines up with the unbled card
  const W = CARD[0] * DPI + 2 * edge, H = CARD[1] * DPI + 2 * edge, stride = 1 + W / 2;
  const raw = Buffer.alloc(stride * H);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const x = (px - edge + 0.5) * 96 / DPI * FREQ, y = (py - edge + 0.5) * 96 / DPI * FREQ;
      let sum = 0;
      for (let o = 0, k = 1; o < OCTAVES; o++, k *= 2) sum += noise(x * k, y * k) / k;
      const alpha = Math.min(MAX, Math.max(0, 0.55 * (sum + 1) / 2 - 0.12));
      const level = Math.round(alpha / MAX * (LEVELS - 1));
      raw[py * stride + 1 + (px >> 1)] |= px & 1 ? level : level << 4;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 4; ihdr[9] = 3;
  const phys = Buffer.alloc(9);
  phys.writeUInt32BE(Math.round(DPI / 0.0254), 0); phys.writeUInt32BE(Math.round(DPI / 0.0254), 4); phys[8] = 1;
  // Every shade is the same ink at a different opacity, so the card's own paper
  // colour shows through and stays exactly as it is in invite.html.
  const palette = Buffer.from(Array.from({ length: LEVELS }, () => INK).flat());
  const alphas = Buffer.from(Array.from({ length: LEVELS }, (_, l) => Math.round(255 * l / (LEVELS - 1) * MAX * OPACITY)));

  const out = path.join(__dirname, file);
  fs.writeFileSync(out, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('pHYs', phys), chunk('PLTE', palette), chunk('tRNS', alphas),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]));
  console.log(`${out}: ${W}x${H}, ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
}

draw('paper-grain.png', 0);
draw('paper-grain-bleed.png', BLEED);
