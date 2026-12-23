import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const SIZE = 256;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return out + inside - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendOver(dst, idx, r, g, b, a) {
  if (a <= 0) return;
  const inv = 1 - a;
  const da = dst[idx + 3] / 255;
  const outA = a + da * inv;
  if (outA <= 0) return;
  dst[idx] = Math.round(((r * a + dst[idx] * da * inv) / outA));
  dst[idx + 1] = Math.round(((g * a + dst[idx + 1] * da * inv) / outA));
  dst[idx + 2] = Math.round(((b * a + dst[idx + 2] * da * inv) / outA));
  dst[idx + 3] = Math.round(outA * 255);
}

export function generateLogoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B1020"/>
      <stop offset="55%" stop-color="#111936"/>
      <stop offset="100%" stop-color="#090D1A"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#38BDF8"/>
      <stop offset="50%" stop-color="#6366F1"/>
      <stop offset="100%" stop-color="#A855F7"/>
    </linearGradient>
  </defs>
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#bg)" stroke="#1E293B" stroke-width="4"/>
  <rect x="52" y="64" width="152" height="128" rx="34" fill="#0F172A" stroke="url(#accent)" stroke-width="10"/>
  <line x1="128" y1="36" x2="128" y2="60" stroke="#38BDF8" stroke-width="10" stroke-linecap="round"/>
  <circle cx="128" cy="34" r="10" fill="#38BDF8"/>
  <circle cx="98" cy="118" r="14" fill="#38BDF8"/>
  <circle cx="158" cy="118" r="14" fill="#A855F7"/>
  <path d="M94 154 H162" stroke="url(#accent)" stroke-width="10" stroke-linecap="round"/>
  <circle cx="40" cy="128" r="8" fill="#6366F1"/>
  <circle cx="216" cy="128" r="8" fill="#6366F1"/>
</svg>
`;
}

export function generateLogoPng() {
  const rgba = Buffer.alloc(SIZE * SIZE * 4, 0);

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const idx = (y * SIZE + x) * 4;
      const px = x + 0.5;
      const py = y + 0.5;

      // Outer rounded tile
      const dTile = sdRoundedRect(px, py, 128, 128, 120, 120, 56);
      const tileAlpha = 1 - smoothstep(-0.8, 0.8, dTile);
      if (tileAlpha <= 0) continue;

      const t = (px + py) / (SIZE * 2);
      const glow = Math.exp(-((px - 88) ** 2 + (py - 72) ** 2) / (2 * 96 ** 2));
      const bgR = Math.round(10 + 10 * t + 22 * glow);
      const bgG = Math.round(15 + 14 * t + 34 * glow);
      const bgB = Math.round(30 + 22 * t + 64 * glow);
      blendOver(rgba, idx, bgR, bgG, bgB, tileAlpha);

      // Subtle outer border
      const borderAlpha = (1 - smoothstep(0.5, 2.2, Math.abs(dTile + 2))) * tileAlpha * 0.65;
      blendOver(rgba, idx, 56, 78, 122, borderAlpha);

      // Antenna stem & node
      const dStem = sdSegment(px, py, 128, 36, 128, 62) - 5;
      blendOver(rgba, idx, 56, 189, 248, (1 - smoothstep(-0.8, 0.8, dStem)) * tileAlpha);
      const dTopNode = Math.hypot(px - 128, py - 34) - 10.5;
      blendOver(rgba, idx, 56, 189, 248, (1 - smoothstep(-0.8, 0.8, dTopNode)) * tileAlpha);

      // Side ears/nodes
      const dLeftEar = Math.hypot(px - 40, py - 128) - 8.5;
      const dRightEar = Math.hypot(px - 216, py - 128) - 8.5;
      blendOver(rgba, idx, 99, 102, 241, (1 - smoothstep(-0.8, 0.8, Math.min(dLeftEar, dRightEar))) * tileAlpha);

      // Inner bot visor card
      const dVisor = sdRoundedRect(px, py, 128, 128, 76, 64, 34);
      const visorFill = (1 - smoothstep(-0.8, 0.8, dVisor)) * tileAlpha;
      blendOver(rgba, idx, 13, 20, 38, visorFill);

      // Gradient visor ring
      const ringDist = Math.abs(dVisor) - 5;
      const ringAlpha = (1 - smoothstep(-0.8, 0.8, ringDist)) * tileAlpha;
      if (ringAlpha > 0) {
        const gt = clamp01((px - 52) / 152);
        const rr = Math.round(56 * (1 - gt) + 168 * gt);
        const rg = Math.round(189 * (1 - gt) + 85 * gt);
        const rb = Math.round(248 * (1 - gt) + 247 * gt);
        blendOver(rgba, idx, rr, rg, rb, ringAlpha);
      }

      // Eyes (cyan -> violet geometric nodes)
      const dEyeL = Math.hypot(px - 98, py - 118) - 14;
      blendOver(rgba, idx, 56, 189, 248, (1 - smoothstep(-0.8, 0.8, dEyeL)) * tileAlpha);

      const dEyeR = Math.hypot(px - 158, py - 118) - 14;
      blendOver(rgba, idx, 168, 85, 247, (1 - smoothstep(-0.8, 0.8, dEyeR)) * tileAlpha);

      // Smile/command bar
      const dBar = sdSegment(px, py, 96, 154, 160, 154) - 5;
      const barAlpha = (1 - smoothstep(-0.8, 0.8, dBar)) * tileAlpha;
      if (barAlpha > 0) {
        const bt = clamp01((px - 96) / 64);
        const br = Math.round(56 * (1 - bt) + 168 * bt);
        const bg2 = Math.round(189 * (1 - bt) + 85 * bt);
        const bb = Math.round(248 * (1 - bt) + 247 * bt);
        blendOver(rgba, idx, br, bg2, bb, barAlpha);
      }
    }
  }

  return encodeRgbaPng(SIZE, SIZE, rgba);
}

async function main() {
  const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const checkOnly = process.argv.includes("--check");
  const svgPath = resolve(rootDir, "logo.svg");
  const pngPath = resolve(rootDir, "logo.png");

  if (checkOnly) {
    const png = await readFile(pngPath);
    if (png.length < 256 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
      throw new Error("logo.png is missing or not a valid PNG file.");
    }
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    if (w !== 256 || h !== 256) {
      throw new Error(`logo.png must be 256x256, got ${w}x${h}.`);
    }
    await readFile(svgPath, "utf8");
    console.log("Verified logo.png (256x256 PNG) and logo.svg.");
    return;
  }

  await writeFile(svgPath, generateLogoSvg(), "utf8");
  await writeFile(pngPath, generateLogoPng());
  console.log("Generated logo.svg and logo.png (256x256).");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
