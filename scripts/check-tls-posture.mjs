#!/usr/bin/env node
/**
 * TLS posture check for a public Munin endpoint (MUNIN-458).
 *
 * Checks, against the live endpoint:
 *   1. chain        FAIL if any CA certificate in the verified chain (intermediates
 *                   and root) has an ECDSA P-256 key. Chrome distrusts such chains
 *                   for public TLS from 2027-03-15.
 *   2. hybrid_group WARN if the server does not complete a handshake restricted to
 *                   the hybrid post-quantum group X25519MLKEM768.
 *   3. leaf_key     WARN if the leaf key type differs from --expect-leaf-key.
 *
 * Output is one JSON object on stdout. Exit codes: 0 ok, 1 warn, 2 fail,
 * 3 usage or connection error. Suitable for a systemd timer or a Heimdall probe.
 *
 * Usage:
 *   node scripts/check-tls-posture.mjs --host <name> [--port 443]
 *        [--expect-leaf-key ec-prime256v1|ec-secp384r1|rsa-2048|...]
 *        [--ca-file <pem>] [--timeout-ms 10000]
 *
 * --ca-file adds a trusted CA (for private or test endpoints); the chain is
 * always verified, never accepted blindly.
 */
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import tls from "node:tls";

const HYBRID_GROUP = "X25519MLKEM768";

function parseArgs(argv) {
  const opts = { port: 443, timeoutMs: 10_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === "--host") opts.host = next();
    else if (arg === "--port") opts.port = Number(next());
    else if (arg === "--expect-leaf-key") opts.expectLeafKey = next();
    else if (arg === "--ca-file") opts.caFile = next();
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(next());
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!opts.host) throw new Error("--host is required");
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error("--port must be 1-65535");
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error("--timeout-ms must be positive");
  return opts;
}

/** "ec-prime256v1", "rsa-2048", "ed25519", ... */
export function describeKey(raw) {
  const key = new X509Certificate(raw).publicKey;
  const type = key.asymmetricKeyType;
  const details = key.asymmetricKeyDetails ?? {};
  if (type === "ec") return `ec-${details.namedCurve ?? "unknown"}`;
  if (type === "rsa" || type === "rsa-pss") return `${type}-${details.modulusLength ?? "unknown"}`;
  return String(type);
}

function connect(opts, extra = {}) {
  return new Promise((resolve, reject) => {
    const ca = opts.caFile ? [...tls.rootCertificates, readFileSync(opts.caFile, "utf8")] : undefined;
    let socket;
    try {
      socket = tls.connect({
        host: opts.host,
        port: opts.port,
        servername: opts.host,
        rejectUnauthorized: true,
        ca,
        ...extra,
      });
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timed out after ${opts.timeoutMs} ms`));
    }, opts.timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const peer = socket.getPeerCertificate(true);
      const ephemeral = socket.getEphemeralKeyInfo?.() ?? {};
      const protocol = socket.getProtocol();
      socket.end();
      resolve({ peer, ephemeral, protocol });
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Leaf first, then each issuer up to the self-issued root. */
function chainOf(peer) {
  const chain = [];
  const seen = new Set();
  let cert = peer;
  while (cert && cert.raw && !seen.has(cert.fingerprint256)) {
    seen.add(cert.fingerprint256);
    chain.push(cert);
    cert = cert.issuerCertificate;
  }
  return chain;
}

export async function checkTlsPosture(opts) {
  const checks = [];
  const base = await connect(opts);
  const chain = chainOf(base.peer);
  const described = chain.map((c) => ({ subject: c.subject?.CN ?? c.subject?.O ?? "?", key: describeKey(c.raw) }));

  const p256Cas = described.slice(1).filter((c) => c.key === "ec-prime256v1");
  checks.push({
    name: "chain",
    status: p256Cas.length > 0 ? "fail" : "ok",
    detail: p256Cas.length > 0
      ? `ECDSA P-256 CA in chain: ${p256Cas.map((c) => c.subject).join(", ")}`
      : `no P-256 CA among ${Math.max(0, described.length - 1)} CA certificate(s)`,
    chain: described,
  });

  const leafKey = described[0]?.key ?? "unknown";
  if (opts.expectLeafKey) {
    checks.push({
      name: "leaf_key",
      status: leafKey === opts.expectLeafKey ? "ok" : "warn",
      detail: leafKey === opts.expectLeafKey ? `leaf key ${leafKey}` : `leaf key changed: expected ${opts.expectLeafKey}, got ${leafKey}`,
    });
  } else {
    checks.push({ name: "leaf_key", status: "ok", detail: `leaf key ${leafKey} (no expectation set)` });
  }

  try {
    await connect(opts, { ecdhCurve: HYBRID_GROUP, minVersion: "TLSv1.3" });
    checks.push({ name: "hybrid_group", status: "ok", detail: `server accepted ${HYBRID_GROUP}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const unsupportedLocally = /curve|group/i.test(message) && !/alert|handshake/i.test(message);
    checks.push({
      name: "hybrid_group",
      status: "warn",
      detail: unsupportedLocally
        ? `cannot test ${HYBRID_GROUP}: local OpenSSL ${process.versions.openssl} lacks it`
        : `server did not accept ${HYBRID_GROUP}: ${message}`,
    });
  }

  const rank = { ok: 0, warn: 1, fail: 2 };
  const status = checks.reduce((worst, c) => (rank[c.status] > rank[worst] ? c.status : worst), "ok");
  return {
    status,
    host: opts.host,
    port: opts.port,
    checked_at: new Date().toISOString(),
    protocol: base.protocol,
    default_group: base.ephemeral?.name ?? null,
    checks,
  };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`check-tls-posture: ${err.message}\n`);
    process.exit(3);
  }
  try {
    const result = await checkTlsPosture(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit({ ok: 0, warn: 1, fail: 2 }[result.status]);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: "error", host: opts.host, port: opts.port, error: err.message })}\n`);
    process.exit(3);
  }
}
