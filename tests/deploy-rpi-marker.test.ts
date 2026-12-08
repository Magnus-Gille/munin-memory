/**
 * deploy-rpi.sh must leave ~/munin-memory/.deployed-commit equal to the HEAD it
 * deployed (MUNIN-449), so drift checks see the revision that is running.
 *
 * Hermetic: ssh, rsync and npm are stubbed on PATH. The ssh stub runs only the
 * marker-writing command, against a scratch directory standing in for the
 * remote deploy dir.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const realDeploy = join(repoRoot, "scripts", "deploy-rpi.sh");
const DEPLOY_USER = "muninci";
const REMOTE_DIR = `/home/${DEPLOY_USER}/munin-memory`;

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) {
    const d = scratch.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

interface Fixture {
  repo: string;
  remote: string;
  bin: string;
  sshLog: string;
}

function makeFixture(opts: { git: boolean }): Fixture {
  const root = mkdtempSync(join(tmpdir(), "munin-deploy-marker-"));
  scratch.push(root);
  const repo = join(root, "repo");
  const remote = join(root, "remote");
  const bin = join(root, "bin");
  const sshLog = join(root, "ssh.log");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(remote);
  mkdirSync(bin);
  copyFileSync(realDeploy, join(repo, "scripts", "deploy-rpi.sh"));
  chmodSync(join(repo, "scripts", "deploy-rpi.sh"), 0o755);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  writeFileSync(join(repo, ".gitignore"), "ssh.log\n");

  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("npm", "exit 0");
  stub("rsync", "exit 0");
  // ssh <user@host> <command>: log every call; execute only the marker write,
  // with the remote deploy dir mapped onto the scratch directory.
  stub(
    "ssh",
    `cmd="\${@: -1}"
printf '%s\\n' "$cmd" >> ${JSON.stringify(sshLog)}
if [[ "$cmd" == *".deployed-commit"* ]]; then
  from=${JSON.stringify(REMOTE_DIR)}; to=${JSON.stringify(remote)}
  bash -c "\${cmd//"$from"/"$to"}"
fi
exit 0`,
  );

  if (opts.git) {
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fixture");
  }
  return { repo, remote, bin, sshLog };
}

function runDeploy(f: Fixture, env: Record<string, string> = {}) {
  return spawnSync("bash", [join(f.repo, "scripts", "deploy-rpi.sh"), "pi.example.invalid", "--server-only"], {
    cwd: f.repo,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${f.bin}:${process.env.PATH ?? ""}`,
      DEPLOY_USER,
      MUNIN_DEPLOY_ALLOW_DIRTY: "",
      ...env,
    },
  });
}

describe("deploy-rpi.sh .deployed-commit marker", () => {
  it("writes the full deployed HEAD plus a newline on a clean tree", () => {
    const f = makeFixture({ git: true });
    const head = git(f.repo, "rev-parse", "HEAD");
    const r = runDeploy(f);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(f.remote, ".deployed-commit"), "utf8")).toBe(`${head}\n`);
    expect(existsSync(join(f.remote, ".deployed-commit.tmp"))).toBe(false);
  });

  it("refuses a dirty tree before contacting the host", () => {
    const f = makeFixture({ git: true });
    writeFileSync(join(f.repo, "README.md"), "edited\n");
    const r = runDeploy(f);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/uncommitted or untracked/);
    expect(existsSync(f.sshLog)).toBe(false);
    expect(existsSync(join(f.remote, ".deployed-commit"))).toBe(false);
  });

  it("refuses untracked files too, since rsync would ship them", () => {
    const f = makeFixture({ git: true });
    writeFileSync(join(f.repo, "stray.txt"), "x\n");
    const r = runDeploy(f);
    expect(r.status).not.toBe(0);
    expect(existsSync(f.sshLog)).toBe(false);
  });

  it("marks the value as dirty when the override is set", () => {
    const f = makeFixture({ git: true });
    const head = git(f.repo, "rev-parse", "HEAD");
    writeFileSync(join(f.repo, "README.md"), "edited\n");
    const r = runDeploy(f, { MUNIN_DEPLOY_ALLOW_DIRTY: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(f.remote, ".deployed-commit"), "utf8")).toBe(`${head}-dirty\n`);
  });

  it("refuses outside a git checkout unless overridden, then writes unknown-dirty", () => {
    const f = makeFixture({ git: false });
    const refused = runDeploy(f);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/not a git checkout/);
    expect(existsSync(f.sshLog)).toBe(false);

    const r = runDeploy(f, { MUNIN_DEPLOY_ALLOW_DIRTY: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(f.remote, ".deployed-commit"), "utf8")).toBe("unknown-dirty\n");
  });

  it("refuses when git status itself fails, even with the override unset", () => {
    const f = makeFixture({ git: true });
    // A git wrapper that fails only for `status`, like a corrupt index would.
    writeFileSync(
      join(f.bin, "git"),
      `#!/bin/bash\nif [[ "$1" == "status" ]]; then echo "fatal: index file corrupt" >&2; exit 128; fi\nexec ${JSON.stringify(spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim())} "$@"\n`,
    );
    chmodSync(join(f.bin, "git"), 0o755);
    const r = runDeploy(f);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/git status failed/);
    expect(existsSync(f.sshLog)).toBe(false);
    expect(existsSync(join(f.remote, ".deployed-commit"))).toBe(false);
  });

  it("does not write the marker when the service restart step fails", () => {
    const f = makeFixture({ git: true });
    writeFileSync(
      join(f.bin, "ssh"),
      `#!/bin/bash\ncmd="\${@: -1}"\n[[ "$cmd" == *"systemctl status"* ]] && exit 3\nfrom=${JSON.stringify(REMOTE_DIR)}; to=${JSON.stringify(f.remote)}\nif [[ "$cmd" == *".deployed-commit"* ]]; then bash -c "\${cmd//"$from"/"$to"}"; fi\nexit 0\n`,
    );
    const r = runDeploy(f);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(f.remote, ".deployed-commit"))).toBe(false);
  });
});
