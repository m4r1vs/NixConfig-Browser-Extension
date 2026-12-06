import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { buildChromiumManifest, buildFirefoxManifest } from "../src/extension/manifest";

const ROOT = path.resolve(import.meta.dir, "..");
const DIST = path.join(ROOT, "dist");

// Pure-TS minimal RGBA PNG generator (zero image-library dependencies) for crisp
// geometric NixOS-snowflake-inspired extension icons at 16/48/128px.
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function renderIconPng(size: number): Uint8Array {
  const stride = 1 + size * 4;
  const raw = new Uint8Array(stride * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = size * 0.44;
  const innerR = size * 0.16;

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type: None
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      // Rounded badge background (#5277C3 NixOS blue) with crisp white hexagonal/node glyph.
      const r = size * 0.22;
      const qx = Math.abs(dx) - (size * 0.45 - r);
      const qy = Math.abs(dy) - (size * 0.45 - r);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;

      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;

      if (sdf <= 0.5) {
        const edgeAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
        // Subtle vertical gradient from #5277C3 to #3B5A9D
        const t = y / Math.max(1, size - 1);
        pr = Math.round(82 * (1 - t) + 59 * t);
        pg = Math.round(119 * (1 - t) + 90 * t);
        pb = Math.round(195 * (1 - t) + 157 * t);
        pa = Math.round(255 * edgeAlpha);

        // White 6-spoke Nix-inspired ring + center dot
        const angle = Math.atan2(dy, dx);
        const spokeAngle = Math.abs(((angle + Math.PI) % (Math.PI / 3)) - Math.PI / 6);
        const spokeDist = Math.sin(spokeAngle) * dist;
        const stroke = Math.max(0.9, size * 0.055);
        const onRing = Math.abs(dist - outerR * 0.62) <= stroke * 0.85;
        const onSpoke = dist >= innerR * 0.8 && dist <= outerR * 0.82 && spokeDist <= stroke * 0.72;
        const onCenter = dist <= innerR * 0.65;

        if (onRing || onSpoke || onCenter) {
          pr = 248;
          pg = 250;
          pb = 252;
        }
      }

      const idx = rowStart + 1 + x * 4;
      raw[idx] = pr;
      raw[idx + 1] = pg;
      raw[idx + 2] = pb;
      raw[idx + 3] = pa;
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, size, false);
  ihdrView.setUint32(4, size, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIhdr = pngChunk("IHDR", ihdr);
  const cIdat = pngChunk("IDAT", deflateSync(raw));
  const cIend = pngChunk("IEND", new Uint8Array(0));

  const total = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let offset = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    total.set(part, offset);
    offset += part.length;
  }
  return total;
}

async function bundleOrFail(config: Parameters<typeof Bun.build>[0]): Promise<void> {
  const result = await Bun.build(config);
  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    throw new Error(`Bun.build failed for ${config.entrypoints.join(", ")}`);
  }
}

async function buildExtensionTarget(target: "firefox" | "chromium"): Promise<void> {
  const outDir = path.join(DIST, target);
  mkdirSync(path.join(outDir, "content"), { recursive: true });
  mkdirSync(path.join(outDir, "popup"), { recursive: true });
  mkdirSync(path.join(outDir, "icons"), { recursive: true });

  await bundleOrFail({
    entrypoints: [path.join(ROOT, "src/extension/background.ts")],
    outdir: outDir,
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "none",
  });

  const contentScripts = [
    "src/extension/content/extract.ts",
    "src/extension/content/read.ts",
    "src/extension/content/localhost-hook.ts",
    "src/extension/content/localhost-relay.ts",
  ];

  for (const script of contentScripts) {
    await bundleOrFail({
      entrypoints: [path.join(ROOT, script)],
      outdir: path.join(outDir, "content"),
      target: "browser",
      format: "iife",
      minify: true,
      sourcemap: "none",
    });
  }

  await bundleOrFail({
    entrypoints: [path.join(ROOT, "src/extension/popup/popup.ts")],
    outdir: path.join(outDir, "popup"),
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "none",
  });

  copyFileSync(
    path.join(ROOT, "src/extension/popup/popup.html"),
    path.join(outDir, "popup/popup.html"),
  );
  copyFileSync(
    path.join(ROOT, "src/extension/popup/popup.css"),
    path.join(outDir, "popup/popup.css"),
  );

  for (const size of [16, 48, 128]) {
    writeFileSync(path.join(outDir, `icons/icon-${size}.png`), renderIconPng(size));
  }

  if (target === "firefox") {
    mkdirSync(path.join(outDir, "experiment"), { recursive: true });
    copyFileSync(
      path.join(ROOT, "src/extension/experiment/zen-tabs-schema.json"),
      path.join(outDir, "experiment/zen-tabs-schema.json"),
    );
    copyFileSync(
      path.join(ROOT, "src/extension/experiment/zen-tabs-api.js"),
      path.join(outDir, "experiment/zen-tabs-api.js"),
    );
  }

  const manifest = target === "firefox" ? buildFirefoxManifest() : buildChromiumManifest();
  writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function main(): Promise<void> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  await Promise.all([
    buildExtensionTarget("firefox"),
    buildExtensionTarget("chromium"),
    bundleOrFail({
      entrypoints: [path.join(ROOT, "src/host/index.ts")],
      outdir: path.join(DIST, "host"),
      target: "bun",
      format: "esm",
      minify: false,
      sourcemap: "none",
    }),
    bundleOrFail({
      entrypoints: [path.join(ROOT, "src/cli/index.ts")],
      outdir: path.join(DIST, "cli"),
      target: "bun",
      format: "esm",
      minify: false,
      sourcemap: "none",
    }),
  ]);

  console.log("Built firefox, chromium, host, and cli targets into dist/");
}

await main();
