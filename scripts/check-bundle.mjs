/**
 * Bundle budget.
 *
 * The entry chunk is the one thing every launch pays for. It used to be 816 kB
 * because react-markdown and the syntax highlighter were imported statically;
 * keeping the renderer lazy is what makes the ~470 kB entry possible. This guard
 * fails a build that quietly drags it back in.
 *
 * Usage: `node scripts/check-bundle.mjs [dist-dir]`
 * The build must have run first.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const DIST = process.argv[2] || "dist/assets";
const LIMIT_KB = Number(process.env.BUNDLE_LIMIT_KB || 600);
const limit = LIMIT_KB * 1000;

let files;
try {
  files = readdirSync(DIST);
} catch {
  console.error(`No ${DIST} directory — run the build first.`);
  process.exit(1);
}

const js = files.filter((f) => f.endsWith(".js"));
const entries = js
  .filter((f) => /^index-.*\.js$/.test(f))
  .map((file) => ({ file, bytes: statSync(join(DIST, file)).size }))
  .sort((a, b) => b.bytes - a.bytes);

if (!entries.length) {
  console.error(`No index-*.js entry chunk found in ${DIST}.`);
  process.exit(1);
}

const main = entries[0];
const kb = (n) => `${(n / 1000).toFixed(1)} kB`;
console.log(`Entry chunk: ${main.file} — ${kb(main.bytes)} (limit ${LIMIT_KB} kB)`);

const markdown = js.find((f) => /^MarkdownRenderer-.*\.js$/.test(f));
if (markdown) {
  console.log(`Markdown chunk: ${markdown} — ${kb(statSync(join(DIST, markdown)).size)} (lazy)`);
} else {
  console.error("MarkdownRenderer chunk is missing — the renderer is back in the entry bundle.");
  process.exit(1);
}

if (main.bytes > limit) {
  console.error(
    `Entry chunk is ${kb(main.bytes)}, over the ${LIMIT_KB} kB budget. ` +
      "Find the statically imported dependency that should be lazy.",
  );
  process.exit(1);
}
