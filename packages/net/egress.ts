// SSRF-hardened egress allowlister and DNS-rebind-proof pinned-IP HTTPS fetcher (SPEC.md Section 6).

import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import {
  AggregateError,
  HEX_BYTES32_RE,
  insist,
  requireCanonicalHttpsOrigin,
} from "../core/identity.ts";
import { verifyIpfsUri } from "../core/manifests.ts";

export interface DnsAddressRecord {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupAll = (hostname: string) => Promise<readonly DnsAddressRecord[]>;

export interface EgressResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type PinnedHttpsTransport = (input: {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly pinnedFamily: 4 | 6;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}) => Promise<EgressResponse>;

export type EgressPolicy =
  | {
      readonly kind: "community";
      readonly verifiedOrigin: string;
    }
  | {
      readonly kind: "ipfs_gateway";
      readonly allowedGatewayOrigins: readonly string[];
    };

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function ipv4InCidr(ipv4: number, base: string, prefixLen: number): boolean {
  const baseInt = parseIpv4(base);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipv4 & mask) === (baseInt & mask);
}

function isForbiddenIpv4(ipv4: number): boolean {
  return (
    ipv4InCidr(ipv4, "0.0.0.0", 8) || // RFC 1122 "this network"
    ipv4InCidr(ipv4, "10.0.0.0", 8) || // RFC 1918 private
    ipv4InCidr(ipv4, "100.64.0.0", 10) || // RFC 6598 CGNAT
    ipv4InCidr(ipv4, "127.0.0.0", 8) || // loopback
    ipv4InCidr(ipv4, "169.254.0.0", 16) || // link-local / cloud metadata
    ipv4InCidr(ipv4, "172.16.0.0", 12) || // RFC 1918 private
    ipv4InCidr(ipv4, "192.0.0.0", 24) || // IETF protocol assignments
    ipv4InCidr(ipv4, "192.0.2.0", 24) || // TEST-NET-1
    ipv4InCidr(ipv4, "192.88.99.0", 24) || // 6to4 relay anycast
    ipv4InCidr(ipv4, "192.168.0.0", 16) || // RFC 1918 private
    ipv4InCidr(ipv4, "198.18.0.0", 15) || // benchmarking
    ipv4InCidr(ipv4, "198.51.100.0", 24) || // TEST-NET-2
    ipv4InCidr(ipv4, "203.0.113.0", 24) || // TEST-NET-3
    ipv4InCidr(ipv4, "224.0.0.0", 4) || // multicast
    ipv4InCidr(ipv4, "240.0.0.0", 4) // reserved + broadcast 255.255.255.255
  );
}

function expandIpv6Groups(rawIp: string): number[] | null {
  if (rawIp.includes("%")) return null;
  let ip = rawIp.toLowerCase();

  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups.
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;

  const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/**
 * Classifies any IPv4 or IPv6 address (normalizing IPv4-mapped IPv6 ::ffff:0:0/96)
 * and returns true if the address is private, loopback, link-local, CGNAT, multicast,
 * documentation, NAT64, reserved, or otherwise outside public global unicast.
 */
export function isForbiddenIpAddress(address: string): boolean {
  const ipVersion = isIP(address);
  if (ipVersion === 4) {
    const v4 = parseIpv4(address);
    return v4 === null || isForbiddenIpv4(v4);
  }
  if (ipVersion !== 6) {
    return true;
  }
  const g = expandIpv6Groups(address);
  if (g === null) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6 (and ::ffff:0:0:0/96 translated)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const mappedV4 = (((g[6]! << 16) | g[7]!) >>> 0);
    return isForbiddenIpv4(mappedV4);
  }
  // ::/128 unspecified or ::1/128 loopback or deprecated IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    return true;
  }
  // 100::/64 discard-only
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }
  // 2001:db8::/32 documentation, 2001:10::/28 ORCHID, 2001::/32 Teredo, 2002::/16 6to4
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000 || (g[1]! & 0xfff0) === 0x0010 || (g[1]! & 0xffe0) === 0x0020)) {
    return true;
  }
  if (g[0] === 0x2002) {
    return true;
  }
  // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00) {
    return true;
  }
  // Only permit global unicast 2000::/3
  if ((g[0]! & 0xe000) !== 0x2000) {
    return true;
  }
  return false;
}

const COMMUNITY_ARTWORK_PATH_RE = /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/artwork$/;
const DISCOVERY_ALLOWED_PARAMS = new Set(["mode", "snapshotId", "cursor", "generation", "since", "limit"]);

/**
 * Enforces SPEC.md Section 6 egress URL allowlisting:
 * - Community origins: canonical HTTPS on port 443, exact 6 allowlisted paths only.
 * - IPFS gateways: explicitly configured canonical HTTPS gateway origins + /ipfs/<canonical-cidv1>.
 * Rejects arbitrary URLs, credentials, custom ports, fragments, dot-segments, and unknown paths.
 */
export function assertAllowedEgressUrl(rawUrl: string, policy: EgressPolicy): URL {
  insist(
    typeof rawUrl === "string" && rawUrl.length > 0 && rawUrl.length <= 2048 && !/[\s\\]/.test(rawUrl),
    "egress_url_rejected",
    "Malformed egress URL",
    400,
  );
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AggregateError("egress_url_rejected", "Unparseable egress URL", 400);
  }
  insist(
    url.protocol === "https:" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      url.hash === "",
    "egress_url_rejected",
    "Egress requires canonical HTTPS origin on port 443 without credentials or fragments",
    400,
  );
  const canonicalOrigin = requireCanonicalHttpsOrigin(url.origin, "egress origin");
  const pathPart = rawUrl.split("?")[0]!;
  insist(
    !pathPart.includes("..") &&
      !/%2e/i.test(pathPart) &&
      !/%2f/i.test(pathPart),
    "egress_url_rejected",
    "Path traversal or encoded slash segments forbidden in egress URL",
    400,
  );

  if (policy.kind === "ipfs_gateway") {
    const allowedOrigins = policy.allowedGatewayOrigins.map((o) =>
      requireCanonicalHttpsOrigin(o, "ipfs gateway origin"),
    );
    insist(
      allowedOrigins.includes(canonicalOrigin),
      "egress_origin_not_allowed",
      "IPFS gateway origin is not in configured allowlist",
      403,
    );
    insist(url.search === "", "egress_path_not_allowed", "IPFS gateway fetch forbids query parameters", 400);
    insist(
      url.pathname.startsWith("/ipfs/") && !url.pathname.slice(6).includes("/"),
      "egress_path_not_allowed",
      "IPFS gateway path must be /ipfs/<cid>",
      400,
    );
    const cidStr = url.pathname.slice(6);
    verifyIpfsUri(`ipfs://${cidStr}`);
    return url;
  }

  const expectedOrigin = requireCanonicalHttpsOrigin(policy.verifiedOrigin, "verified community origin");
  insist(
    canonicalOrigin === expectedOrigin,
    "egress_origin_not_allowed",
    "Community egress URL does not match currently Web2-verified canonical origin",
    403,
  );

  const p = url.pathname;
  if (
    p === "/.well-known/pirate-client.json" ||
    p === "/api/public/community/avatar.jpg" ||
    p === "/api/public/community/cover.jpg" ||
    COMMUNITY_ARTWORK_PATH_RE.test(p)
  ) {
    insist(url.search === "", "egress_path_not_allowed", `Query parameters forbidden on ${p}`, 400);
    return url;
  }

  if (p === "/api/public/discovery/v1") {
    const seen = new Set<string>();
    for (const [key] of url.searchParams.entries()) {
      insist(
        DISCOVERY_ALLOWED_PARAMS.has(key) && !seen.has(key),
        "egress_query_not_allowed",
        `Disallowed or duplicate discovery query parameter: ${key}`,
        400,
      );
      seen.add(key);
    }
    return url;
  }

  if (p === "/api/public/authors") {
    const keys = [...url.searchParams.keys()];
    insist(keys.length === 1 && keys[0] === "ids", "egress_query_not_allowed", "Authors endpoint requires single ids parameter", 400);
    const idsRaw = url.searchParams.get("ids") ?? "";
    const ids = idsRaw.split(",");
    insist(
      ids.length >= 1 &&
        ids.length <= 32 &&
        new Set(ids).size === ids.length &&
        ids.every((id) => HEX_BYTES32_RE.test(id)),
      "egress_query_not_allowed",
      "Authors ids query must contain 1..32 distinct lowercase bytes32 identifiers",
      400,
    );
    return url;
  }

  throw new AggregateError("egress_path_not_allowed", `Path ${p} is not allowlisted for community egress`, 403);
}

const defaultLookupAll: DnsLookupAll = async (hostname: string) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
};

const defaultPinnedHttpsTransport: PinnedHttpsTransport = async ({
  url,
  pinnedAddress,
  pinnedFamily,
  timeoutMs,
  maxBytes,
  headers,
  signal,
}) => {
  return new Promise<EgressResponse>((resolve, reject) => {
    let settled = false;
    let activeRes: { destroy(): void } | null = null;
    let wallTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (wallTimer !== null) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const pinnedLookup: https.RequestOptions["lookup"] = (_host, options, callback) => {
      if (typeof options === "object" && options !== null && options.all) {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            addresses: { address: string; family: number }[],
          ) => void
        )(null, [{ address: pinnedAddress, family: pinnedFamily }]);
      } else {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number,
          ) => void
        )(null, pinnedAddress, pinnedFamily);
      }
    };

    const requestOptions: https.RequestOptions = {
      protocol: "https:",
      hostname: url.hostname,
      port: 443,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      servername: url.hostname,
      rejectUnauthorized: true,
      agent: false,
      family: pinnedFamily,
      lookup: pinnedLookup,
      headers: {
        ...headers,
        host: url.hostname,
        "accept-encoding": "identity",
        connection: "close",
      },
    };
    const req = https.request(requestOptions, (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          fail(new AggregateError("egress_redirect_forbidden", `HTTP redirect ${status} rejected`, 502));
          return;
        }
        const normalizedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") {
            normalizedHeaders[k.toLowerCase()] = v;
          } else if (Array.isArray(v)) {
            normalizedHeaders[k.toLowerCase()] = v.join(", ");
          }
        }
        const rawCl = normalizedHeaders["content-length"];
        if (rawCl !== undefined && /^\d+$/.test(rawCl.trim()) && Number(rawCl.trim()) > maxBytes) {
          res.destroy();
          req.destroy();
          fail(
            new AggregateError(
              "egress_response_too_large",
              `Egress Content-Length ${rawCl} exceeded cap of ${maxBytes} bytes`,
              502,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            fail(
              new AggregateError(
                "egress_response_too_large",
                `Egress response exceeded cap of ${maxBytes} bytes`,
                502,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            status,
            headers: normalizedHeaders,
            body: new Uint8Array(Buffer.concat(chunks, total)),
          });
        });
        res.on("error", (err) => {
          fail(new AggregateError("egress_transport_error", `Response stream error: ${err.message}`, 502));
        });
      },
    );

    const onAbort = () => {
      activeRes?.destroy();
      req.destroy();
      fail(new AggregateError("egress_timeout", `Egress request exceeded wall-clock deadline (${timeoutMs}ms)`, 504));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    wallTimer = setTimeout(onAbort, timeoutMs);

    req.setTimeout(timeoutMs, () => {
      activeRes?.destroy();
      req.destroy();
      fail(new AggregateError("egress_timeout", `Egress request timed out after ${timeoutMs}ms`, 504));
    });
    req.on("error", (err) => {
      fail(new AggregateError("egress_transport_error", `Request error: ${err.message}`, 502));
    });
    req.end();
  });
};

export interface EgressClient {
  fetch(input: {
    readonly url: string;
    readonly policy: EgressPolicy;
    readonly maxBytes: number;
    readonly timeoutMs: number;
    readonly headers?: Readonly<Record<string, string>>;
  }): Promise<EgressResponse>;
}

/**
 * Creates an SSRF-hardened egress client:
 * - Enforces strict URL/path allowlists;
 * - Resolves DNS once and rejects the request if ANY returned A/AAAA record is non-public;
 * - Pins the socket connection to the exact validated IP while preserving TLS hostname checks;
 * - Forbids redirects and unapproved proxies;
 * - Enforces strict response byte caps, timeouts, and per-origin concurrency limits.
 */
export function createEgressClient(options?: {
  readonly lookupAll?: DnsLookupAll;
  readonly transport?: PinnedHttpsTransport;
  readonly maxConcurrentPerOrigin?: number;
}): EgressClient {
  const lookupAll = options?.lookupAll ?? defaultLookupAll;
  const transport = options?.transport ?? defaultPinnedHttpsTransport;
  const maxConcurrent = options?.maxConcurrentPerOrigin ?? 4;
  insist(maxConcurrent >= 1 && maxConcurrent <= 64, "invalid_egress_concurrency");

  const activeByOrigin = new Map<string, number>();

  return {
    async fetch(input) {
      insist(input.maxBytes >= 1 && input.maxBytes <= 32 * 1024 * 1024, "invalid_egress_max_bytes");
      insist(input.timeoutMs >= 50 && input.timeoutMs <= 60_000, "invalid_egress_timeout");
      const url = assertAllowedEgressUrl(input.url, input.policy);
      const cur = activeByOrigin.get(url.origin) ?? 0;
      insist(
        cur < maxConcurrent,
        "egress_origin_concurrency_exceeded",
        `Origin ${url.origin} reached max concurrent connections (${maxConcurrent})`,
        429,
      );
      activeByOrigin.set(url.origin, cur + 1);

      const startedAtMs = Date.now();
      const deadlineAtMs = startedAtMs + input.timeoutMs;
      const ac = new AbortController();
      let overallTimer: ReturnType<typeof setTimeout> | null = null;
      const deadlinePromise = new Promise<never>((_, reject) => {
        overallTimer = setTimeout(() => {
          ac.abort();
          reject(
            new AggregateError(
              "egress_timeout",
              `Egress request exceeded total deadline of ${input.timeoutMs}ms`,
              504,
            ),
          );
        }, input.timeoutMs);
      });

      try {
        const lookupPromise = lookupAll(url.hostname);
        lookupPromise.catch(() => {});
        const records = await Promise.race([lookupPromise, deadlinePromise]);
        insist(records.length > 0, "egress_dns_empty", `DNS lookup returned no addresses for ${url.hostname}`, 502);
        for (const rec of records) {
          insist(
            !isForbiddenIpAddress(rec.address),
            "egress_ip_forbidden",
            `Refused non-public IP ${rec.address} for ${url.hostname}`,
            403,
          );
        }
        const chosen = records[0]!;
        const remainingMs = deadlineAtMs - Date.now();
        if (remainingMs <= 0) {
          ac.abort();
          throw new AggregateError(
            "egress_timeout",
            `Egress DNS resolution exhausted total deadline of ${input.timeoutMs}ms`,
            504,
          );
        }

        const transportPromise = transport({
          url,
          pinnedAddress: chosen.address,
          pinnedFamily: chosen.family,
          timeoutMs: remainingMs,
          maxBytes: input.maxBytes,
          headers: input.headers ?? {},
          signal: ac.signal,
        });
        transportPromise.catch(() => {});
        const res = await Promise.race([transportPromise, deadlinePromise]);
        insist(
          res.status < 300 || res.status >= 400,
          "egress_redirect_forbidden",
          `HTTP redirect ${res.status} rejected`,
          502,
        );
        insist(
          res.body.byteLength <= input.maxBytes,
          "egress_response_too_large",
          `Egress response exceeded cap of ${input.maxBytes} bytes`,
          502,
        );
        return res;
      } finally {
        if (overallTimer !== null) {
          clearTimeout(overallTimer);
        }
        ac.abort();
        const next = (activeByOrigin.get(url.origin) ?? 1) - 1;
        if (next <= 0) activeByOrigin.delete(url.origin);
        else activeByOrigin.set(url.origin, next);
      }
    },
  };
}
