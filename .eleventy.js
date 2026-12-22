const fs = require("fs");
const { DateTime } = require("luxon");
const { optimizeAll } = require("./tools/images");

module.exports = function (eleventyConfig) {

  eleventyConfig.addPassthroughCopy("assets");
  eleventyConfig.addPassthroughCopy({ "src/CNAME": "CNAME" }); // custom domain

  // Start each build with an empty output folder so removed files don't stay
  // published, and strip photo metadata before anything is copied.
  let cleaned = false;
  eleventyConfig.on("eleventy.before", async ({ directories }) => {
    if (!cleaned) {
      fs.rmSync(directories.output, { recursive: true, force: true });
      cleaned = true;
    }
    await optimizeAll();
  });

  eleventyConfig.addFilter("date", (dateObj, format = "MMMM d, yyyy") => {
    if (!dateObj) return "";
    if (typeof dateObj === "string") {
      return DateTime.fromISO(dateObj).toFormat(format);
    }
    return DateTime.fromJSDate(dateObj).toFormat(format);
  });

  eleventyConfig.addFilter("toMillis", (dateObj) => {
    if (!dateObj) return 0;
    if (dateObj === "now") {
      return DateTime.now().setZone("America/Denver").startOf("day").toMillis();
    }
    if (typeof dateObj === "string") {
      return DateTime.fromISO(dateObj).toMillis();
    }
    if (dateObj instanceof Date) {
      return DateTime.fromJSDate(dateObj).toMillis();
    }
    return 0;
  });

  return {
    dir: {
      input: "src",
      output: "docs",
      includes: "_includes",
      layouts: "_layouts"
    }
  };
};
