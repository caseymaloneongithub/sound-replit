/**
 * Web-sized copies of the product photos (Erika Aiwen Studio shoot, delivered 2026-11-28).
 *
 * The originals are 6000x4000 JPEGs of 10 to 22 MB each and stay OUT of the repo. This
 * writes the few widths each page needs, as WebP, into attached_assets/photos/, where
 * client/src/lib/site-photos.ts imports them. Nothing is cropped here: every copy keeps
 * the frame the photographer delivered, and the page crops with object-position.
 *
 * Usage: node scripts/make-site-photos.mjs <folder holding the original JPEGs>
 * Safe to run again: it rewrites the same files.
 */
import sharp from "sharp";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "attached_assets", "photos");
const original = (name) => "SoundKombucha-" + name + "-ErikaAiwenStudio.jpg";

/** [original, slug, widths]. A photo is listed only where a page uses it. */
const PHOTOS = [
  // All six cans
  ["All", "lineup-beach", [900, 1600, 2400]],
  ["All-GoldenGardens", "cooler-beach", [700, 1200, 2000]],
  ["All-Stacked", "stack-beach", [700, 1200]],
  // Trays, for the trade
  ["Tray", "tray-carried", [700, 1200]],
  ["All-BallardLocks", "trays-ballard-locks", [700, 1200, 2000]],
  // One flavor out in the world (portrait)
  ["Bonfire-Campfire", "bonfire-life", [600, 1000]],
  ["IslandHop-GoldenGardens", "island-hop-life", [600, 1000]],
  ["Mist-HenryArt", "mist-life", [600, 1000]],
  ["Northzest-BallardLocks", "northzest-life", [600, 1000]],
  ["Sunbreak-Marina", "sunbreak-life", [600, 1000]],
  ["Wildberry-Trail", "wildberry-life", [600, 1000]],
  // One can on the sand (landscape), the same framing for every flavor
  ["Bonfire", "bonfire-beach", [700, 1200]],
  ["IslandHop", "island-hop-beach", [700, 1200]],
  ["Mist", "mist-beach", [700, 1200]],
  ["Northzest", "northzest-beach", [700, 1200]],
  ["Sunbreak", "sunbreak-beach", [700, 1200]],
  ["Wildberry", "wildberry-beach", [700, 1200]],
];

const dir = process.argv[2];
if (!dir || !existsSync(dir)) {
  console.error("Usage: node scripts/make-site-photos.mjs <folder holding the original JPEGs>");
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });

let total = 0;
for (const [name, slug, widths] of PHOTOS) {
  const src = path.join(dir, original(name));
  if (!existsSync(src)) {
    console.error("Missing: " + src);
    process.exitCode = 1;
    continue;
  }
  for (const w of widths) {
    const file = path.join(OUT, slug + "-" + w + ".webp");
    // rotate() applies the camera's orientation; metadata is dropped (the files carry no credit fields).
    const info = await sharp(src).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 80, effort: 5 }).toFile(file);
    const kb = Math.round(statSync(file).size / 1024);
    total += kb;
    console.log((slug + "-" + w + ".webp").padEnd(34) + (info.width + "x" + info.height).padEnd(11) + kb + " KB");
  }
}
console.log("Total " + (total / 1024).toFixed(1) + " MB in " + OUT);
