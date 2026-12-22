// Strips metadata (including GPS location) from images and shrinks oversized ones.
// Runs automatically on every build and commit. Manual use: node tools/images.js [files...]
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const ROOT = path.join(__dirname, "..");
const IMAGES = path.join(ROOT, "assets", "images");
// Formats that browsers can't show, or that don't belong on the site.
const BANNED = /\.(heic|heif|zip|tiff?|dng|raw)$/i;
const RASTER = /\.(jpe?g|png|webp)$/i;
const BIG_FILE = 600 * 1024;

const maxSide = (file) => (file.split(path.sep).includes("board") ? 800 : 1600);

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

async function inspect(input) {
  const meta = await sharp(input).metadata();
  return {
    format: meta.format,
    hasMetadata: Boolean(meta.exif || meta.xmp || meta.iptc),
    side: Math.max(meta.width, meta.height),
  };
}

// Returns true if the file was rewritten.
async function optimize(file) {
  if (!RASTER.test(file)) return false;
  const input = fs.readFileSync(file);
  const { format, hasMetadata, side } = await inspect(input);
  const limit = maxSide(file);
  const mustRewrite = hasMetadata || side > limit;
  if (!mustRewrite && input.length <= BIG_FILE) return false;

  // rotate() applies the camera's orientation before the metadata is dropped.
  const image = sharp(input)
    .rotate()
    .resize({ width: limit, height: limit, fit: "inside", withoutEnlargement: true });
  if (format === "jpeg") image.jpeg({ quality: 82, mozjpeg: true });
  if (format === "png") image.png({ palette: true, quality: 90, compressionLevel: 9 });
  if (format === "webp") image.webp({ quality: 82 });
  const output = await image.toBuffer();

  // Don't keep re-compressing a file that is only slightly too big.
  if (!mustRewrite && output.length > input.length * 0.9) return false;
  fs.writeFileSync(file, output);
  return true;
}

async function optimizeAll(files = walk(IMAGES)) {
  const changed = [];
  for (const file of files) {
    if (await optimize(file)) changed.push(path.relative(ROOT, path.resolve(file)));
  }
  return changed;
}

module.exports = { optimizeAll, inspect, walk, maxSide, BANNED, RASTER, ROOT, IMAGES };

if (require.main === module) {
  const files = process.argv.slice(2);
  optimizeAll(files.length ? files : undefined).then((changed) =>
    changed.forEach((file) => console.log(`optimized ${file}`))
  );
}
