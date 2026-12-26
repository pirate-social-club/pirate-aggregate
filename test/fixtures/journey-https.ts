import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { RequestListener, Server } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";

const host = "aggregate.invalid";

export const mirrorHosts = ["gateway.invalid", "app.pirate.invalid"] as const;

async function journeyCertificate(root: string, hosts: string[]) {
  const dir = await mkdtemp(join(root, "journey-tls-"));
  try {
    const file = join(dir, "key.pem");
    const cert = execFileSync("openssl", [
      "req", "-config", "/dev/null", "-x509", "-newkey", "rsa:2048", "-noenc", "-keyout", file, "-days", "1",
      "-subj", "/CN=" + host, "-addext", "subjectAltName=" + hosts.map(name => "DNS:" + name).join(","),
      "-addext", "basicConstraints=critical,CA:FALSE",
    ], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
    const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
    return { key: await readFile(file), cert, pin: createHash("sha256").update(spki).digest("base64") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function withJourneyBrowser(root: string, server: Server, run: (browser: Browser) => Promise<void>,
  mirror?: RequestListener) {
  const hosts = mirror ? [host, ...mirrorHosts] : [host];
  const { key, cert, pin } = await journeyCertificate(root, hosts);
  // Share the service handler while leaving the HTTP probes' listener under caller control.
  let blocked = 0, cookies = 0, reads = 0;
  const listener = createServer({ key, cert }, (req, res) => {
    if (!hosts.includes(req.headers.host ?? "") || req.method !== "GET" || req.headers.cookie ||
        req.headers.authorization || req.headers.referer) {
      blocked++;
      res.writeHead(400).end();
      return;
    }
    res.once("finish", () => {
      if (res.hasHeader("set-cookie")) cookies++;
    });
    if (mirror && req.headers.host !== host) {
      mirror(req, res);
      return;
    }
    reads++;
    server.emit("request", req, res);
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback TCP listener");
    const mappings = hosts.map(name => "MAP " + name + ":443 127.0.0.1:" + address.port);
    const browser = await chromium.launch({
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=" + mappings.join(", ") + ", MAP * ~NOTFOUND",
        "--ignore-certificate-errors-spki-list=" + pin,
      ],
    });
    try {
      await run(browser);
    } finally {
      await browser.close();
    }
    assert.ok(reads > 0, "No browser requests reached the HTTPS listener");
    assert.equal(blocked, 0, "Unexpected host, method, credentials or referrer");
    assert.equal(cookies, 0, "Unexpected Set-Cookie response");
  } finally {
    await new Promise<void>((resolve, reject) => {
      listener.close(error => error ? reject(error) : resolve());
      listener.closeAllConnections();
    });
  }
}
