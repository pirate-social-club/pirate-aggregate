import type { CommunityDetail, PostDetail } from "./contract.ts";

export function documentPolicy(origin: string): string {
  return [
    "default-src 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'",
    "frame-ancestors 'none'", "script-src 'self'", "style-src 'self'",
    `connect-src ${origin}`, `img-src ${origin}`, `media-src ${origin}`,
  ].join("; ");
}

const head = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Pirate</title>`;

export function renderUnavailable(): string {
  return `${head}
<meta property="og:title" content="Pirate">
</head>
<body>This page is unavailable.</body>
</html>`;
}

function attribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function renderShare(origin: string, detail: CommunityDetail | PostDetail): { html: string; deadline: number } {
  const { item, snapshot } = detail;
  // Parsed post detail contains exactly one community. Picture paths are also checked by the reader.
  const community = "communities" in detail ? detail.communities[0] : detail.item;
  const deadline = Math.min(snapshot.deadlineMs, item.deadlineMs, community.deadlineMs);
  let path = `/d/${detail.deploymentId}/c/${item.communityId}`;
  let pin = "";
  let title: string;
  let description: string | undefined;
  let image: string | null | undefined;
  if (item.kind === "community") {
    title = item.display?.name ?? "Pirate";
    description = item.display?.description;
    image = item.display?.cover?.url ?? item.display?.avatar?.url;
  } else if (item.kind === "song" || item.kind === "video") {
    path += `/p/${item.postId}`;
    pin = `/r/${item.displayedRevision}/${item.manifestSha256}`;
    title = item.kind === "song" ? item.titleOverride ?? item.originalTitle : `Video · ${item.backingSongTitle}`;
    description = community.display?.name;
    image = item.kind === "song" ? item.artworkUrl : null;
  } else {
    throw new Error("Unsupported share item");
  }

  const canonical = attribute(origin + path);
  const html = `${head}
<link rel="canonical" href="${canonical}">
<meta property="og:url" content="${canonical}">
<meta property="og:type" content="website">
<meta property="og:title" content="${attribute(title)}">
${description !== undefined ? `<meta property="og:description" content="${attribute(description)}">` : ""}
${image ? `<meta property="og:image" content="${attribute(origin + image)}">` : ""}
<link rel="stylesheet" href="/styles.css">
<script type="module" src="/app.js"></script>
</head>
<body>
<div id="root" data-initial-route="#${attribute(path + pin)}"></div>
<noscript>Enable JavaScript to browse songs and communities.</noscript>
</body>
</html>`;
  return { html, deadline };
}
