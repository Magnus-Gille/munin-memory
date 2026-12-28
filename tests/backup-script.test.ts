import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createTestStorage } from "./helpers/test-storage.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const backupScript = join(repoRoot, "scripts", "backup-to-nas.sh");
const statusScript = join(repoRoot, "scripts", "nas-backup-status.sh");
const backupUnit = readFileSync(join(repoRoot, "munin-backup.service"), "utf8");
const TEST_STORAGE = createTestStorage("backup-script");
const testPath = (name: string): string => join(TEST_STORAGE.dir, name);
// Keep mount and outside fixtures as distinct siblings under one unique root.
// This remains outside-safe when TMPDIR itself is /tmp on Linux.
const mountFixture = join(TEST_STORAGE.dir, "mounted-volume");
const outsideFixture = join(TEST_STORAGE.dir, "outside-volume");

const scratchDirs: string[] = [];

function scriptEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, MUNIN_NAS_BACKUP_STATUS_BIN: "true" };
  // Failure-path fixtures must never publish to an operator's real dashboard.
  // Tests of reporting explicitly supply their own helper or synthetic values.
  delete env.HEIMDALL_HUB_URL;
  delete env.HEIMDALL_FLEET_TOKEN;
  return env;
}

function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "munin-backup-safety-"));
  scratchDirs.push(dir);
  return dir;
}

/** The free-space preflight stats the source DB, so it must exist. */
function makeDummyDb(dir: string): string {
  const p = join(dir, "memory.db");
  writeFileSync(p, "x".repeat(4096));
  return p;
}

function writeExecutable(path: string, body: string): string {
  writeFileSync(path, body, { mode: 0o755 });
  return path;
}

/**
 * Stub `sqlite3` so the snapshot/integrity steps succeed without a real
 * database. Keeps the destination-safety tests hermetic and independent of
 * whether the sqlite3 CLI is installed on the runner.
 */
function stubSqlite3(binDir: string): void {
  writeExecutable(
    join(binDir, "sqlite3"),
    `#!/bin/bash
sql="\${@: -1}"
if [[ "\$sql" == "VACUUM INTO '"* ]]; then
  f="\${sql#VACUUM INTO \\'}"
  : > "\${f%\\'}"
  exit 0
fi
if [[ "\$sql" == *integrity_check* ]]; then
  echo ok
  exit 0
fi
exit 0
`,
  );
}

const hasSqlite3 = spawnSync("sqlite3", ["--version"]).status === 0;

afterEach(() => {
  vi.unstubAllEnvs();
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(TEST_STORAGE.cleanup);

describe("backup destination safety", () => {
  it("keeps inherited temporary paths intact when configuration fails before staging", () => {
    const scratch = makeScratch();
    const inherited = join(scratch, "caller-owned.db");
    const statusLog = join(scratch, "status.log");
    const statusBin = writeExecutable(join(scratch, "status"), `#!/bin/bash\necho "$1" >> "${statusLog}"\nexit 23\n`);
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      writeFileSync(`${inherited}${suffix}`, "caller-owned");
    }
    const result = spawnSync("bash", [backupScript], {
      env: { ...scriptEnv(), LOCAL_TMP: inherited, MUNIN_BACKUP_MODE: "invalid", MUNIN_NAS_BACKUP_STATUS_BIN: statusBin },
      encoding: "utf8",
    });
    expect(result.status).toBe(64);
    expect(readFileSync(statusLog, "utf8").trim()).toBe("fail");
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      expect(existsSync(`${inherited}${suffix}`)).toBe(true);
    }
  });

  it("isolates script fixtures from inherited dashboard configuration and status hooks", () => {
    const scratch = makeScratch();
    const marker = join(scratch, "unexpected-status-call");
    const binDir = join(scratch, "bin");
    mkdirSync(binDir);
    const fakeCurl = writeExecutable(join(binDir, "curl"), `#!/bin/bash\ntouch "${marker}"\nexit 0\n`);
    vi.stubEnv("HEIMDALL_HUB_URL", "https://heimdall.example.invalid/status");
    vi.stubEnv("HEIMDALL_FLEET_TOKEN", "synthetic-test-token");
    vi.stubEnv("MUNIN_NAS_BACKUP_STATUS_BIN", fakeCurl);
    const env: NodeJS.ProcessEnv = { ...scriptEnv(), PATH: `${binDir}:${process.env.PATH ?? ""}` };
    const backup = spawnSync("bash", [backupScript], { env: { ...env, MUNIN_BACKUP_MODE: "invalid" }, encoding: "utf8" });
    const status = spawnSync("bash", [statusScript, "fail"], { env, encoding: "utf8" });
    expect(backup.status).toBe(64);
    expect(status.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(env.HEIMDALL_HUB_URL).toBeUndefined();
    expect(env.HEIMDALL_FLEET_TOKEN).toBeUndefined();
    expect(env.MUNIN_NAS_BACKUP_STATUS_BIN).toBe("true");
  });

  it("fails closed before snapshotting when no destination is explicitly configured", () => {
    const env: NodeJS.ProcessEnv = { ...scriptEnv(), HOME: testPath("home") };
    delete env.MUNIN_BACKUP_DIR;

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no backup destination is configured");
  });

  it("fails closed when no mount root is explicitly configured", () => {
    const env: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      HOME: testPath("home"),
      MUNIN_BACKUP_DIR: testPath("mount/munin-memory"),
    };
    delete env.MUNIN_BACKUP_MOUNT;

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("requires MUNIN_BACKUP_MOUNT");
  });

  it("fails before snapshotting when the configured mount is not active", () => {
    const env: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      HOME: testPath("home"),
      MUNIN_BACKUP_DIR: join(mountFixture, "munin-memory"),
      MUNIN_BACKUP_MOUNT: mountFixture,
      MUNIN_MOUNTPOINT_BIN: "false",
    };

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not an active mountpoint");
  });

  it("rejects a destination outside the configured mount root", () => {
    const env: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      HOME: testPath("home"),
      MUNIN_BACKUP_DIR: join(outsideFixture, "munin-memory"),
      MUNIN_BACKUP_MOUNT: mountFixture,
      MUNIN_MOUNTPOINT_BIN: "true",
    };

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be inside MUNIN_BACKUP_MOUNT");
  });

  it("rejects the system root as a backup mount", () => {
    const env: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      HOME: testPath("home"),
      MUNIN_BACKUP_DIR: testPath("munin-memory"),
      MUNIN_BACKUP_MOUNT: "/",
      MUNIN_MOUNTPOINT_BIN: "true",
    };

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("MUNIN_BACKUP_MOUNT must not be /");
  });

  it("requires the destination to be a strict child of the mount root", () => {
    const env: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      HOME: testPath("home"),
      MUNIN_BACKUP_DIR: "/tmp",
      MUNIN_BACKUP_MOUNT: "/tmp",
      MUNIN_MOUNTPOINT_BIN: "true",
    };

    const result = spawnSync("bash", [backupScript], { env, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be a child of MUNIN_BACKUP_MOUNT");
  });

  it.each([
    { statusExit: 0, retentionExit: 0, expectedExit: 0, expectedStatus: "pass" },
    { statusExit: 23, retentionExit: 0, expectedExit: 0, expectedStatus: "pass" },
    { statusExit: 0, retentionExit: 75, expectedExit: 75, expectedStatus: "fail" },
    { statusExit: 23, retentionExit: 75, expectedExit: 75, expectedStatus: "fail" },
  ])("preserves remote backup outcome with status exit $statusExit and retention exit $retentionExit", ({ statusExit, retentionExit, expectedExit, expectedStatus }) => {
    // Remote mode had no test coverage at all before the two destination models
    // were unified: the deployed script hardcoded its host, so nothing exercised it.
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const landed = join(scratch, "landed");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(landed, { recursive: true });
    stubSqlite3(binDir);

    // Stub ssh/rsync as local filesystem operations against `landed`.
    const sshLog = join(scratch, "ssh.log");
    const statusLog = join(scratch, "status.log");
    writeExecutable(
      join(binDir, "fake-ssh"),
      `#!/bin/bash\nhost="$1"; shift\necho "$host :: $*" >> "${sshLog}"\nif [[ "$*" == *"stat -c"* ]]; then\n  f=$(printf '%s' "$*" | sed -nE "s/.*'([^']*memory-[^']*\\.db)'.*/\\1/p" | head -1)\n  b=$(basename "$f")\n  wc -c < "${landed}/$b" 2>/dev/null | tr -d ' '\n  exit 0\nfi\nif [[ "$*" == *"bash -s"* ]]; then exit ${retentionExit}; fi\nexit 0\n`,
    );
    writeExecutable(
      join(binDir, "fake-rsync"),
      `#!/bin/bash\nsrc="\${@: -2:1}"; dst="\${@: -1}"\ncp "$src" "${landed}/$(basename "$dst")"\n`,
    );
    const statusBin = writeExecutable(join(binDir, "status"), `#!/bin/bash\necho "$1" >> "${statusLog}"\nexit ${statusExit}\n`);

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_HOST: "backup@example.invalid",
        MUNIN_BACKUP_REMOTE_DIR: "/srv/backups/munin",
        MUNIN_SSH_BIN: join(binDir, "fake-ssh"),
        MUNIN_RSYNC_BIN: join(binDir, "fake-rsync"),
        MUNIN_NAS_BACKUP_STATUS_BIN: statusBin,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(expectedExit);
    expect(result.stdout).toContain("mode=remote");
    expect(spawnSync("ls", [landed], { encoding: "utf8" }).stdout).toMatch(/memory-\d{4}-\d{2}-\d{2}-\d{4}\.db/);
    expect(readFileSync(statusLog, "utf8").trim()).toBe(expectedStatus);
  });

  it("fails when the remote copy does not match the snapshot size", () => {
    // rsync exiting 0 does not prove the expected bytes are readable at the
    // destination under the expected name. Verify, do not trust the exit status.
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const statusLog = join(scratch, "status.log");
    mkdirSync(binDir, { recursive: true });
    stubSqlite3(binDir);
    const statusBin = writeExecutable(join(binDir, "status"), `#!/bin/bash\necho "$1" >> "${statusLog}"\n`);
    writeExecutable(join(binDir, "fake-ssh"), `#!/bin/bash\nif [[ "$*" == *"stat -c"* ]]; then echo 1; fi\nexit 0\n`);
    writeExecutable(join(binDir, "fake-rsync"), `#!/bin/bash\nexit 0\n`);

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_HOST: "backup@example.invalid",
        MUNIN_BACKUP_REMOTE_DIR: "/srv/backups/munin",
        MUNIN_SSH_BIN: join(binDir, "fake-ssh"),
        MUNIN_RSYNC_BIN: join(binDir, "fake-rsync"),
        MUNIN_NAS_BACKUP_STATUS_BIN: statusBin,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(69);
    expect(result.stderr).toContain("did not land intact");
    expect(result.stderr).toContain("Retention was NOT run");
    expect(readFileSync(statusLog, "utf8").trim()).toBe("fail");
  });

  it("publishes the exact fixed status payload without putting the token in curl argv", () => {
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const argsPath = join(scratch, "curl-args");
    const headerPath = join(scratch, "curl-header");
    const bodyPath = join(scratch, "curl-body");
    mkdirSync(binDir, { recursive: true });
    writeExecutable(
      join(binDir, "curl"),
      `#!/bin/bash
printf '%s\\n' "$@" > "${argsPath}"
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --header|-H)
      shift
      case "$1" in @*) cat "\${1#@}" > "${headerPath}" ;; esac
      ;;
    --data-raw)
      shift
      printf '%s' "$1" > "${bodyPath}"
      ;;
  esac
  shift
done
`,
    );

    const result = spawnSync("bash", [statusScript, "pass"], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HEIMDALL_HUB_URL: "https://heimdall.example.invalid/status",
        HEIMDALL_FLEET_TOKEN: "secret-token-must-not-be-argv",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(readFileSync(bodyPath, "utf8")).toBe(
      '{"service":"munin","panel":"nas-backup","kind":"status","label":"NAS backup","state":"pass","message":"NAS backup completed successfully"}',
    );
    expect(readFileSync(headerPath, "utf8")).toBe("Authorization: Bearer secret-token-must-not-be-argv\n");
    expect(readFileSync(argsPath, "utf8")).not.toContain("secret-token-must-not-be-argv");
  });

  it("publishes the exact fixed fail payload without putting the token in curl argv", () => {
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const argsPath = join(scratch, "curl-args");
    const headerPath = join(scratch, "curl-header");
    const bodyPath = join(scratch, "curl-body");
    mkdirSync(binDir, { recursive: true });
    writeExecutable(
      join(binDir, "curl"),
      `#!/bin/bash
printf '%s\\n' "$@" > "${argsPath}"
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --header|-H)
      shift
      case "$1" in @*) cat "\${1#@}" > "${headerPath}" ;; esac
      ;;
    --data-raw)
      shift
      printf '%s' "$1" > "${bodyPath}"
      ;;
  esac
  shift
done
`,
    );

    const result = spawnSync("bash", [statusScript, "fail"], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HEIMDALL_HUB_URL: "https://heimdall.example.invalid/status",
        HEIMDALL_FLEET_TOKEN: "secret-token-must-not-be-argv",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(readFileSync(bodyPath, "utf8")).toBe(
      '{"service":"munin","panel":"nas-backup","kind":"status","label":"NAS backup","state":"fail","message":"NAS backup failed"}',
    );
    expect(readFileSync(headerPath, "utf8")).toBe("Authorization: Bearer secret-token-must-not-be-argv\n");
    expect(readFileSync(argsPath, "utf8")).not.toContain("secret-token-must-not-be-argv");
  });

  it("treats a missing status configuration and transport failure as best effort", () => {
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const marker = join(scratch, "curl-called");
    mkdirSync(binDir, { recursive: true });
    writeExecutable(join(binDir, "curl"), `#!/bin/bash\ntouch "${marker}"\nexit 7\n`);

    const missingEnv: NodeJS.ProcessEnv = {
      ...scriptEnv(),
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };
    delete missingEnv.HEIMDALL_HUB_URL;
    delete missingEnv.HEIMDALL_FLEET_TOKEN;
    const missing = spawnSync("bash", [statusScript, "fail"], {
      env: missingEnv,
      encoding: "utf8",
    });
    expect(missing.status).toBe(0);
    expect(existsSync(marker)).toBe(false);

    const transport = spawnSync("bash", [statusScript, "fail"], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HEIMDALL_HUB_URL: "https://heimdall.example.invalid/status",
        HEIMDALL_FLEET_TOKEN: "token",
      },
      encoding: "utf8",
    });
    expect(transport.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it("fails closed when the remote size probe returns non-numeric output", () => {
    // GNU stat's `-f` means --file-system, so a BSD-style probe on a GNU host
    // prints a filesystem report instead of failing. Comparing that against a
    // byte count would compare garbage — demand a bare integer.
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    mkdirSync(binDir, { recursive: true });
    stubSqlite3(binDir);
    writeExecutable(
      join(binDir, "fake-ssh"),
      `#!/bin/bash\nif [[ "$*" == *"stat -c"* ]]; then echo "  File: \\"/srv\\"  ID: 0 Namelen: 255"; fi\nexit 0\n`,
    );
    writeExecutable(join(binDir, "fake-rsync"), `#!/bin/bash\nexit 0\n`);

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_HOST: "backup@example.invalid",
        MUNIN_BACKUP_REMOTE_DIR: "/srv/backups/munin",
        MUNIN_SSH_BIN: join(binDir, "fake-ssh"),
        MUNIN_RSYNC_BIN: join(binDir, "fake-rsync"),
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("did not land intact");
    expect(result.stderr).toContain("Retention was NOT run");
  });

  it("rejects a remote mode that is missing its required configuration", () => {
    const scratch = makeScratch();
    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_MODE: "remote",
      },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("requires MUNIN_BACKUP_HOST");
  });

  it("rejects an unknown destination mode instead of guessing", () => {
    const scratch = makeScratch();
    const result = spawnSync("bash", [backupScript], {
      env: { ...scriptEnv(), HOME: scratch, MUNIN_BACKUP_MODE: "nas" },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be 'remote' or 'local'");
  });

  it("keeps rsync uncompressed — -z is a pessimisation on a fast LAN", () => {
    // Pins the intent recorded in the script so it is not "tidied" back to -az.
    const body = readFileSync(backupScript, "utf8");
    expect(body).toMatch(/rsync[^\n]*-a\s/);
    expect(body).not.toMatch(/\$RSYNC_BIN"?\s+-az/);
  });

  it("loads the ops environment file where the explicit destination is configured", () => {
    expect(backupUnit).toContain("EnvironmentFile=-<ops-dir>/.env");
  });

  it("aborts when the mount disappears between the preflight check and the write", () => {
    // Regression: the mount was validated once, before a potentially slow SQLite
    // snapshot. If a removable/NAS mount dropped during the snapshot, `mkdir -p`
    // silently recreated the destination on the root filesystem and the backup
    // "succeeded" locally — the exact fallback README.md says cannot happen.
    const scratch = makeScratch();
    const mount = join(scratch, "mount");
    const dest = join(mount, "munin-memory");
    const binDir = join(scratch, "bin");
    mkdirSync(mount, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubSqlite3(binDir);

    // Succeeds on the first call (preflight), fails on every later call.
    const stateFile = join(scratch, "mount-calls");
    const mountpointBin = writeExecutable(
      join(binDir, "mountpoint-flaky"),
      `#!/bin/bash
n=\$(cat "${stateFile}" 2>/dev/null || echo 0)
n=\$((n + 1))
echo "\$n" > "${stateFile}"
[ "\$n" -le 1 ] && exit 0
exit 1
`,
    );

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_DIR: dest,
        MUNIN_BACKUP_MOUNT: mount,
        MUNIN_MOUNTPOINT_BIN: mountpointBin,
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no longer an active mountpoint");
    // The critical assertion: nothing was written to the unmounted path.
    expect(existsSync(dest)).toBe(false);
  });

  it("removes the snapshot when it did not land on the mounted filesystem", () => {
    // The final path-based check cannot be made atomic in shell, so a narrow race
    // survives between the last check and `install`. Post-write verification must
    // turn a wrong-location write into a loud failure rather than a silently
    // successful backup left on the root filesystem.
    const scratch = makeScratch();
    const mount = join(scratch, "mount");
    const dest = join(mount, "munin-memory");
    const binDir = join(scratch, "bin");
    mkdirSync(dest, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubSqlite3(binDir);

    // Passes every pre-write check, fails only the post-write revalidation.
    const stateFile = join(scratch, "mount-calls");
    const mountpointBin = writeExecutable(
      join(binDir, "mountpoint-late-fail"),
      `#!/bin/bash
n=\$(cat "${stateFile}" 2>/dev/null || echo 0)
n=\$((n + 1))
echo "\$n" > "${stateFile}"
[ "\$n" -le 3 ] && exit 0
exit 1
`,
    );

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_DIR: dest,
        MUNIN_BACKUP_MOUNT: mount,
        MUNIN_MOUNTPOINT_BIN: mountpointBin,
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("did not land on the mounted filesystem");
    // The stray snapshot must not be left behind.
    expect(spawnSync("ls", [dest], { encoding: "utf8" }).stdout.trim()).toBe("");
  });

  it("rejects a destination reached through a symlinked path component", () => {
    // Regression: containment was purely lexical, so a symlink inside the mount
    // resolved outside it and both mkdir and install followed it — writing the
    // plaintext database off the mounted volume while reporting success.
    const scratch = makeScratch();
    const mount = join(scratch, "mount");
    const outside = join(scratch, "outside");
    const binDir = join(scratch, "bin");
    mkdirSync(mount, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubSqlite3(binDir);
    symlinkSync(outside, join(mount, "escape"));

    const result = spawnSync("bash", [backupScript], {
      env: {
        ...scriptEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: scratch,
        MUNIN_BACKUP_DB: makeDummyDb(scratch),
        MUNIN_BACKUP_DIR: join(mount, "escape"),
        MUNIN_BACKUP_MOUNT: mount,
        MUNIN_MOUNTPOINT_BIN: "true",
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("symlink");
    // Nothing may be written through the escaping link.
    expect(existsSync(join(outside, "memory.db"))).toBe(false);
    expect(spawnSync("ls", [outside], { encoding: "utf8" }).stdout.trim()).toBe("");
  });
});

describe("snapshot under concurrent writes (MUNIN-421)", () => {
  it.skipIf(!hasSqlite3)("completes with VACUUM INTO while another connection writes, and the integrity check passes", async () => {
    const scratch = makeScratch();
    const binDir = join(scratch, "bin");
    const remoteDir = join(scratch, "remote");
    const staging = join(scratch, "staging");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(staging, { recursive: true });
    const db = join(scratch, "memory.db");
    const seed = spawnSync(
      "sqlite3",
      [db, "PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<20000) INSERT INTO t(v) SELECT hex(randomblob(64)) FROM c;"],
      { encoding: "utf8" },
    );
    expect(seed.status).toBe(0);

    // Stubbed remote copy: no network, no NAS. "ssh" runs nothing remote but
    // answers the size probe; "rsync" copies into a local directory.
    writeExecutable(
      join(binDir, "fake-ssh"),
      `#!/bin/bash
if [[ "$*" == *"stat -c"* ]]; then
  f=$(printf '%s' "$*" | grep -o "memory-[0-9-]*[.]db" | head -1)
  stat -c '%s' "${remoteDir}/$(basename "$f")" 2>/dev/null || stat -f '%z' "${remoteDir}/$(basename "$f")"
fi
exit 0
`,
    );
    writeExecutable(join(binDir, "fake-rsync"), `#!/bin/bash\ncp "$2" "${remoteDir}/$(basename "\${3#*:}")"\n`);

    // Concurrent writer: a separate connection committing continuously.
    const stopFile = join(scratch, "stop");
    const spawnWriter = () => spawn(
      "bash",
      ["-c", `while [ ! -e "${stopFile}" ]; do sqlite3 "${db}" "PRAGMA busy_timeout=5000; INSERT INTO t(v) SELECT hex(randomblob(64)) FROM t LIMIT 200;" >/dev/null 2>&1; done`],
      { stdio: "ignore" },
    );
    // Several aggressive writers to provoke "database is locked" on an unguarded snapshot.
    const writers = [spawnWriter(), spawnWriter(), spawnWriter()];
    try {
      await new Promise((r) => setTimeout(r, 300));
      const result = spawnSync("bash", [backupScript], {
        env: {
          ...scriptEnv(),
          HOME: scratch,
          MUNIN_BACKUP_DB: db,
          ...(process.env.MUNIN_TEST_BUSY_TIMEOUT_MS ? { MUNIN_BACKUP_BUSY_TIMEOUT_MS: process.env.MUNIN_TEST_BUSY_TIMEOUT_MS } : {}),
          MUNIN_BACKUP_STAGING: staging,
          MUNIN_BACKUP_HOST: "backup@example.invalid",
          MUNIN_BACKUP_REMOTE_DIR: remoteDir,
          MUNIN_SSH_BIN: join(binDir, "fake-ssh"),
          MUNIN_RSYNC_BIN: join(binDir, "fake-rsync"),
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      const out = `${result.stdout}\n${result.stderr}`;
      expect(result.status, out).toBe(0);
      expect(result.stderr).not.toContain("ERROR");
      expect(result.stdout).toContain("Backup complete: memory-");
      for (const marker of ["snapshot start", "snapshot done", "integrity_check ok", "transfer start", "retention done"]) {
        expect(result.stdout).toContain(`[step] ${marker}`);
      }
      const names = spawnSync("ls", [remoteDir], { encoding: "utf8" }).stdout.trim().split("\n");
      expect(names).toHaveLength(1);
      const copy = join(remoteDir, names[0]!);
      const check = spawnSync("sqlite3", [copy, "PRAGMA integrity_check;"], { encoding: "utf8" });
      expect(check.stdout.trim()).toBe("ok");
      expect(existsSync(join(staging, names[0]!))).toBe(false);
    } finally {
      writeFileSync(stopFile, "");
      await Promise.all(writers.map((w) => new Promise((r) => w.once("exit", r))));
    }
  }, 90_000);

  it("uses VACUUM INTO, not the online .backup API", () => {
    const src = readFileSync(backupScript, "utf8");
    expect(src).toContain("VACUUM INTO");
    expect(src).not.toMatch(/sqlite3 "\$DB" "?'?\.backup/);
  });
});

describe("offsite snapshot under concurrent writes (MUNIN-430)", () => {
  it.skipIf(!hasSqlite3)("VACUUM INTO succeeds while other connections write, and the integrity check passes", async () => {
    const scratch = makeScratch();
    const scriptsDir = join(scratch, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const snapshotScript = join(scriptsDir, "offsite-snapshot.sh");
    writeExecutable(snapshotScript, readFileSync(join(repoRoot, "scripts", "offsite-snapshot.sh"), "utf8"));
    // Stub the shared push so the test stays hermetic: it only records the staging contents.
    const handoffMarker = join(scratch, "handoff-ok");
    writeExecutable(
      join(scriptsDir, "offsite-backup.sh"),
      `#!/bin/bash\n[ "$(ls "$MIMIR_OFFSITE_ROOT")" = "munin.sqlite" ] && : > "${handoffMarker}"\nexit 0\n`,
    );
    const db = join(scratch, "data", "memory.db");
    mkdirSync(dirname(db), { recursive: true });
    const seed = spawnSync(
      "sqlite3",
      [db, "PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<20000) INSERT INTO t(v) SELECT hex(randomblob(64)) FROM c;"],
      { encoding: "utf8" },
    );
    expect(seed.status).toBe(0);

    const stopFile = join(scratch, "stop");
    const spawnWriter = () => spawn(
      "bash",
      ["-c", `while [ ! -e "${stopFile}" ]; do sqlite3 "${db}" "PRAGMA busy_timeout=5000; INSERT INTO t(v) SELECT hex(randomblob(64)) FROM t LIMIT 200;" >/dev/null 2>&1; done`],
      { stdio: "ignore" },
    );
    const writers = [spawnWriter(), spawnWriter(), spawnWriter()];
    try {
      await new Promise((r) => setTimeout(r, 300));
      const result = spawnSync("bash", [snapshotScript], {
        env: {
          ...scriptEnv(),
          HOME: scratch,
          MUNIN_OFFSITE_DB: db,
          MUNIN_OFFSITE_STAGING: join(scratch, "staging"),
          MUNIN_OFFSITE_LOCK: join(scratch, "snapshot.lock"),
          MIMIR_OFFSITE_LOG: join(scratch, "offsite.log"),
          // Test hook: force 0 to reproduce the pre-fix behaviour (red run).
          ...(process.env.MUNIN_TEST_BUSY_TIMEOUT_MS ? { MUNIN_OFFSITE_BUSY_TIMEOUT_MS: process.env.MUNIN_TEST_BUSY_TIMEOUT_MS } : {}),
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      const out = `${result.stdout}\n${result.stderr}`;
      expect(result.status, out).toBe(0);
      expect(result.stderr).toContain("integrity_check=ok");
      expect(existsSync(handoffMarker)).toBe(true);
      const check = spawnSync("sqlite3", [join(scratch, "staging", "munin.sqlite"), "PRAGMA integrity_check;"], { encoding: "utf8" });
      expect(check.stdout.trim()).toBe("ok");
    } finally {
      writeFileSync(stopFile, "");
      await Promise.all(writers.map((w) => new Promise((r) => w.once("exit", r))));
    }
  }, 90_000);

  it("sets a busy timeout on both sqlite3 calls", () => {
    const src = readFileSync(join(repoRoot, "scripts", "offsite-snapshot.sh"), "utf8");
    expect(src).toMatch(/"\$SQLITE" -cmd "\.timeout \$\{BUSY_TIMEOUT_MS\}" "\$DB" "VACUUM INTO/);
    expect(src).toMatch(/"\$SQLITE" -cmd "\.timeout \$\{BUSY_TIMEOUT_MS\}" "\$SNAP"/);
  });
});
