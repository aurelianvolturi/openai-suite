#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const srcJs = path.join(__dirname, "src", "app.js");
const srcCss = path.join(__dirname, "src", "styles.css");
const distDir = path.join(__dirname, "dist");
const outHtml = path.join(distDir, "app.html");

const { outputFiles } = await esbuild.build({
  absWorkingDir: pluginRoot,
  entryPoints: [srcJs],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  write: false
});

const css = fs.readFileSync(srcCss, "utf8");

// Escape closing </script> tags safely inside inline script
const safeJs = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenAI &amp; Codex Suite</title>
  <style>${css}</style>
</head>
<body>
  <div id="root"></div>
  <script>${safeJs}</script>
</body>
</html>
`;

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(outHtml, html, "utf8");
console.log(
  `Built ${outHtml} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KB)`
);
