#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const srcJs = path.join(__dirname, "src", "app.js");
const srcCss = path.join(__dirname, "src", "styles.css");
const distDir = path.join(__dirname, "dist");
const outHtml = path.join(distDir, "app.html");

function resolveEsbuildBinary() {
  const archMap = { x64: "x64", arm64: "arm64" };
  const platMap = { linux: "linux", darwin: "darwin", win32: "win32" };
  const plat = platMap[process.platform];
  const arch = archMap[process.arch];
  const exe = process.platform === "win32" ? "esbuild.exe" : "esbuild";

  const candidates = [
    plat && arch
      ? path.join(
          pluginRoot,
          "node_modules",
          "@esbuild",
          `${plat}-${arch}`,
          "bin",
          exe
        )
      : null,
    path.join(pluginRoot, "node_modules", ".bin", exe)
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "esbuild";
}

const esbuildBin = resolveEsbuildBinary();
const bundledJs = execFileSync(
  esbuildBin,
  [
    srcJs,
    "--bundle",
    "--format=iife",
    "--platform=browser",
    "--target=es2022",
    "--minify"
  ],
  { cwd: pluginRoot, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }
);

const css = fs.readFileSync(srcCss, "utf8");

// Escape closing </script> tags safely inside inline script
const safeJs = bundledJs.replace(/<\/script/gi, "<\\/script");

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
