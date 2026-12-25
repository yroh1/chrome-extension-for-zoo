import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

const watch = process.argv.includes("--watch");
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
for (const f of ["manifest.json", "sidepanel.html", "sidepanel.css", "background.js", "capture-main.js", "icons"]) cpSync(`src/${f}`, `dist/${f}`, { recursive: true });
cpSync("node_modules/pdfjs-dist/build/pdf.worker.min.mjs", "dist/pdf.worker.min.mjs"); // PDF text extraction, runs locally
cpSync("proxy", "dist/proxy", { recursive: true }); // ships with the zip; not used by the extension itself

const ctx = await esbuild.context({
  entryPoints: ["src/sidepanel.js"],
  bundle: true,
  format: "esm",
  target: "chrome120",
  outfile: "dist/sidepanel.js",
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  logLevel: "info",
});
if (watch) await ctx.watch();
else {
  await ctx.rebuild();
  await ctx.dispose();
}
