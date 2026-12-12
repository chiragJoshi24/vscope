import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

const config = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["vscode"],
  outfile: "dist/extension.js",
  minify: !watch,
  sourcemap: watch,
};

if (watch) {
  (await esbuild.context(config)).watch();
  console.log("watching…");
} else {
  await esbuild.build(config);
  console.log("built");
}
