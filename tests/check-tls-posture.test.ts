/**
 * MUNIN-458: the TLS posture check must alert on a P-256 CA in the served
 * chain, a server that refuses the hybrid PQ group, and a changed leaf key.
 * Hermetic: a local TLS server with throwaway certificates from the openssl CLI.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:tls";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "scripts", "check-tls-posture.mjs");
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
const [major, minor] = (process.versions.openssl ?? "0.0").split(".").map(Number);
const nodeHasHybrid = major > 3 || (major === 3 && minor >= 5);

const dir = mkdtempSync(join(tmpdir(), "munin-tls-posture-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function openssl(...args: string[]): void {
  const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl ${args.join(" ")}: ${r.stderr}`);
}

type KeySpec = "p256" | "p384" | "rsa";
function keyArgs(spec: KeySpec): string[] {
  if (spec === "rsa") return ["-newkey", "rsa:2048"];
  return ["-newkey", "ec", "-pkeyopt", `ec_paramgen_curve:${spec === "p256" ? "P-256" : "P-384"}`];
}

/** CA + leaf for localhost; returns paths. */
function makePki(name: string, ca: KeySpec, leaf: KeySpec, san = "localhost") {
  const p = (f: string) => join(dir, `${name}-${f}`);
  openssl("req", "-x509", ...keyArgs(ca), "-nodes", "-keyout", p("ca.key"), "-out", p("ca.pem"),
    "-days", "2", "-subj", `/CN=${name} Test CA`,
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  openssl("req", ...keyArgs(leaf), "-nodes", "-keyout", p("leaf.key"), "-out", p("leaf.csr"), "-subj", `/CN=${san}`);
  writeFileSync(p("ext.cnf"), `subjectAltName=DNS:${san}\nbasicConstraints=CA:FALSE\n`);
  openssl("x509", "-req", "-in", p("leaf.csr"), "-CA", p("ca.pem"), "-CAkey", p("ca.key"), "-CAcreateserial",
    "-out", p("leaf.pem"), "-days", "2", "-extfile", p("ext.cnf"));
  return { ca: p("ca.pem"), leafCert: p("leaf.pem"), leafKey: p("leaf.key") };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

async function serve(pki: ReturnType<typeof makePki>, ecdhCurve: string): Promise<number> {
  const server = createServer({
    cert: readFileSync(pki.leafCert, "utf8") + readFileSync(pki.ca, "utf8"),
    key: readFileSync(pki.leafKey),
    ecdhCurve,
  }, (sock) => sock.end());
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return (server.address() as AddressInfo).port;
}

function run(port: number, ca: string, extra: string[] = []): Promise<{ code: number; json: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "--host", "localhost", "--port", String(port), "--ca-file", ca, "--timeout-ms", "5000", ...extra]);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code: code ?? -1, json: JSON.parse(out || "{}") }));
  });
}

// Offer the hybrid group only where this Node's OpenSSL supports it, so the
// chain and verification tests still run on older runtimes.
const MIXED = nodeHasHybrid ? "X25519MLKEM768:X25519" : "X25519";

type Check = { name: string; status: string; detail: string };
const check = (json: Record<string, unknown>, name: string) =>
  (json.checks as Check[]).find((c) => c.name === name)!;

describe.skipIf(!hasOpenssl)("check-tls-posture.mjs", () => {
  it.skipIf(!nodeHasHybrid)("passes a P-384 CA chain with the hybrid group accepted", async () => {
    const pki = makePki("good", "p384", "p256");
    const port = await serve(pki, MIXED);
    const { code, json } = await run(port, pki.ca, ["--expect-leaf-key", "ec-prime256v1"]);
    expect(json.status).toBe("ok");
    expect(code).toBe(0);
    expect(check(json, "chain").status).toBe("ok");
    expect(check(json, "hybrid_group").status).toBe("ok");
    expect(check(json, "leaf_key").status).toBe("ok");
  });

  it("fails on a P-256 CA in the chain (induced failure)", async () => {
    const pki = makePki("p256ca", "p256", "rsa");
    const port = await serve(pki, MIXED);
    const { code, json } = await run(port, pki.ca);
    expect(code).toBe(2);
    expect(json.status).toBe("fail");
    expect(check(json, "chain").detail).toMatch(/P-256 CA in chain: p256ca Test CA/);
  });

  it.skipIf(!nodeHasHybrid)("warns when the server refuses the hybrid group (induced regression)", async () => {
    const pki = makePki("classic", "rsa", "rsa");
    const port = await serve(pki, "X25519");
    const { code, json } = await run(port, pki.ca);
    expect(code).toBe(1);
    expect(check(json, "hybrid_group").status).toBe("warn");
    expect(check(json, "chain").status).toBe("ok");
  });

  it("warns when the leaf key type changes", async () => {
    const pki = makePki("leafchg", "rsa", "rsa");
    const port = await serve(pki, MIXED);
    const { code, json } = await run(port, pki.ca, ["--expect-leaf-key", "ec-prime256v1"]);
    expect(code).toBe(1);
    expect(check(json, "leaf_key").detail).toMatch(/expected ec-prime256v1, got rsa-2048/);
  });

  it("rejects a certificate for another hostname", async () => {
    const pki = makePki("wronghost", "p384", "p384", "other.example");
    const port = await serve(pki, MIXED);
    const { code, json } = await run(port, pki.ca);
    expect(code).toBe(3);
    expect(json.status).toBe("error");
    expect(String(json.error)).toMatch(/altnames|hostname|other\.example/i);
  });

  it("never accepts an untrusted chain", async () => {
    const pki = makePki("untrusted", "p384", "p384");
    const other = makePki("other", "p384", "p384");
    const port = await serve(pki, "X25519");
    const { code, json } = await run(port, other.ca);
    expect(code).toBe(3);
    expect(json.status).toBe("error");
  });
});
