// Fails if the published site has leftover files, photo metadata, or unsupported formats.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { inspect, walk, maxSide, BANNED, RASTER, ROOT } = require("./images");

async function main() {
  const problems = [];
  const relative = (dir) => walk(dir).map((file) => path.relative(dir, file)).sort();

  // Build into an empty folder; anything in docs/ that isn't there is a leftover.
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "site-check-"));
  try {
    execFileSync("npx", ["@11ty/eleventy", `--output=${fresh}`, "--quiet"], { cwd: ROOT });
    const expected = new Set(relative(fresh));
    const docs = path.join(ROOT, "docs");
    for (const file of relative(docs)) {
      // Past-event pages come and go with the date; the nightly build handles those.
      if (!expected.has(file) && !file.startsWith("events/past/page/")) {
        problems.push(`leftover file: docs/${file} (run "npm run build")`);
      }
    }
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }

  for (const dir of ["assets", "docs"]) {
    for (const file of walk(path.join(ROOT, dir))) {
      const name = path.relative(ROOT, file);
      if (BANNED.test(file)) problems.push(`unsupported file type: ${name} (convert to JPG or delete)`);
      if (!RASTER.test(file)) continue;
      const { hasMetadata, side } = await inspect(file);
      if (hasMetadata) problems.push(`photo metadata (may include GPS): ${name}`);
      if (side > maxSide(file)) problems.push(`oversized image: ${name}`);
    }
  }

  problems.forEach((problem) => console.error(problem));
  if (problems.length) process.exit(1);
  console.log("Site check passed.");
}

main();
