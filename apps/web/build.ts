import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { normalizePublicReportUrl, requireCanonicalHttpsOrigin } from "../../packages/core/identity.ts";

interface BuildOptions {
  origin: string;
  reportUrl: string | null;
  outdir: string;
  testOnly?: true;
}

export function publicSettings({ origin, reportUrl, testOnly }: Omit<BuildOptions, "outdir">) {
  // Only the in-process browser suite can opt in to a disposable HTTP listener.
  if (testOnly && /^http:\/\/(localhost|127\.0\.0\.1):[1-9][0-9]{0,4}$/.test(origin)) {
    if (new URL(origin).origin !== origin) throw new Error("Invalid loopback API");
  } else {
    requireCanonicalHttpsOrigin(origin, "aggregate API");
  }
  if (reportUrl !== null) {
    reportUrl = normalizePublicReportUrl(reportUrl);
    if (new URL(reportUrl).port) throw new Error("Custom report port");
  }
  return { origin, reportUrl };
}

export async function buildWeb(options: BuildOptions) {
  const { origin, reportUrl } = publicSettings(options);
  const { outdir } = options;
  const src = resolve(import.meta.dirname, "src/aggregate");
  const policy = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'",
    "script-src 'self'", "style-src 'self'", "object-src 'none'",
    ...["connect", "img", "media"].map(kind => kind + "-src " + origin),
  ].join("; ");
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [resolve(src, "main.ts")], outfile: resolve(outdir, "app.js"),
    bundle: true, platform: "browser", format: "esm", target: "es2022", minify: true,
    define: {
      __AGGREGATE_API__: JSON.stringify(origin),
      __AGGREGATE_REPORT__: JSON.stringify(reportUrl),
    },
  });
  await copyFile(resolve(src, "styles.css"), resolve(outdir, "styles.css"));
  await writeFile(resolve(outdir, "index.html"), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>Pirate · Songs</title>
<link rel="stylesheet" href="./styles.css">
<script type="module" src="./app.js"></script>
</head>
<body><div id="root"></div><noscript>Enable JavaScript to browse songs and communities.</noscript></body>
</html>
`);
}

if (import.meta.main) {
  await buildWeb({
    origin: process.env.AGGREGATE_API_ORIGIN ?? "",
    reportUrl: process.env.AGGREGATE_REPORT_URL ?? null,
    outdir: resolve(import.meta.dirname, "dist"),
  });
}
