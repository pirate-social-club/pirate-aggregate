# Static mirror

The ordinary HTTPS site remains the primary site. Mirror fragments stay in
the browser. Copy link always uses the canonical HTTPS path, where the
server checks current permission before serving an Open Graph preview.
The mirror contains no media, data snapshot or offline grants. For You,
Songs, Communities and playback still require the testnet read service.
See [the client contract](SPEC.md#8-web-client-specification-and-outbound-links).

## Build and verify

Use a clean reviewed checkout in an isolated build environment with Node 24
and the dependencies specified in `package.json`. Record the exact source,
Node version and resolved dependency tree with any release candidate.
This repository pins direct versions but has no committed dependency lock.
Use the same toolchain for independent rebuilds.

Export `AGGREGATE_API_ORIGIN` from the approved public configuration. It must
be an exact lowercase HTTPS DNS origin on the default port without credentials,
a path, trailing slash, query or fragment. It is also the canonical share
origin. The mirror has no default, ignores `AGGREGATE_REPORT_URL` and has
no runtime configuration. Never supply secrets. Set `dir` to a new directory
under a private, writable parent. Keep other writers out through verification.

```sh
npm run build:mirror -- "$dir"
npm run check:mirror -- "$dir"
```

Only `web/app.js`, `web/index.html` and `web/styles.css` form the mirror.
The sibling `inventory.json` records each bare filename, byte length and
lowercase hexadecimal SHA-256 digest, plus `apiOrigin` and `directoryCid`.
The UnixFS directory uses CIDv1, sorted bare filenames, raw leaves, balanced
layout with 174 children per node and 262144-byte chunks. Exclude the
`web/` prefix, inventory, timestamps and file modes when reproducing the CID.

The checker rebuilds from trusted source and compares the exact entries,
bytes and inventory. Reject any mismatch. Discard incomplete outputs.
Preserve the approved commit, build inputs and inventory separately from
the hosted files. The inventory alone cannot authenticate the package.

## CI evidence

The `release-ready` job builds with `https://aggregate.invalid` and logs the
CID and SHA-256 of a fixed-order, fixed-metadata ustar archive. It extracts
that archive into a fresh `web/` directory, copies the inventory alongside
it and rechecks both. Chromium loads the extracted files at a nested gateway
path on desktop and a separate HNS-like root on a phone-sized screen.
The tests use a loopback HTTPS service and disposable PostgreSQL data to
check anonymous requests, canonical copy, artwork, audio and expiry.

Download `aggregate-static-mirror` for `web.tar` and `inventory.json`.
The separate `build-inputs.json` records the source tree, Node and npm
versions, and the paths, versions and integrity values from the CI lock.
Retain it for comparison and preserve the full resolved lock privately
for a release build. Keep both files outside the web root.

Open `mirror-gateway.png` and `mirror-hns.png` in `aggregate-browser`.
These synthetic artifacts expire after 14 days. They establish no live
name or gateway status. A real API choice requires a separate reviewed build.

## Before any publication

Any future use of `piratex.eth` via `piratex.eth.limo` needs separate
owner approval, a verified content path, redundant retention and a dedicated
IPNS renewal monitor with alerts well before the 168-hour validity window ends.
Use HTTPS with a dedicated origin and the correct trailing slash.
A shared path gateway cannot isolate unrelated scripts or service workers.
Confirm the directory CID with a second implementation. Verify the served
files against the approved inventory and test independent resolvers, hash
navigation and canonical share routes. Resolve the reporting destination
before launch. This mirror omits the optional report link even if the
primary sets one. Adding it needs a reviewed build and a new CID.

On Handshake, serve the approved static files directly at `app.pirate`.
The mirror is read-only. Provide no sign-in and never proxy authentication
or writes. Check the signed DNS records, resolution, the TLS certificate and
the TLSA record. In a current Handshake client, verify the served files
against the approved inventory. Test playback, withdrawal and hash navigation.
Confirm that copied links use the canonical HTTPS site. If a check fails,
keep the mirror offline. A plain unavailable page is sufficient.

Serve both mirrors with correct MIME types and security headers, including
CSP with `frame-ancestors`. Require cookie-free origins for static delivery
and the API. Even the initial navigation and same-origin assets can carry
ambient cookies.
Require credential-free CORS for the API, no redirects and no service
worker. The meta policy restricts API, image and media requests to the
fixed origin. Confirm the separate replay and public traffic gates before
enabling readers.

For a separately approved `piratex.eth` rollback, verify the previous
package from its reviewed commit and origin. Confirm the retained CID
and previous name configuration. Check that the package respects current
read permissions before restoring it. If uncertain, keep the mirror out
of service and direct readers to HTTPS. Old immutable copies may persist.
Continue enforcing all withdrawals and expiry at the API.
