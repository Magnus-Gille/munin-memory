import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoConfig, AutoTokenizer, env } from "@huggingface/transformers";
import { withPinnedEmbeddingSource } from "../src/internal/embedding-source.js";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const OTHER_REVISION = "abcdef0123456789abcdef0123456789abcdef01";
const MODEL_ID = "owner/repo";
function sourceState() {
  return {
  localModelPath: env.localModelPath,
  allowLocalModels: env.allowLocalModels,
  allowRemoteModels: env.allowRemoteModels,
  cacheDir: env.cacheDir,
  useFSCache: env.useFSCache,
  useBrowserCache: env.useBrowserCache,
  useCustomCache: env.useCustomCache,
  remoteHost: env.remoteHost,
  remotePathTemplate: env.remotePathTemplate,
  fetch: env.fetch,
  };
}
const originalSourceState = sourceState();
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(env, originalSourceState);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixtureDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "munin-pinned-source-"));
  directories.push(directory);
  return directory;
}

function writeConfig(path: string, marker: string): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "config.json"), JSON.stringify({
    model_type: "bert",
    hidden_size: marker === "old-local" ? 17 : 23,
    num_hidden_layers: marker === "old-local" ? 91 : marker === "pinned" ? 3 : 7,
    marker,
  }));
}

describe("withPinnedEmbeddingSource", () => {
  it("uses the cached pinned revision instead of unversioned local config and never fetches", async () => {
    const root = fixtureDirectory();
    const cacheDir = join(root, "cache");
    const localRoot = join(root, "models");
    writeConfig(join(localRoot, MODEL_ID), "old-local");
    writeConfig(join(cacheDir, MODEL_ID, REVISION), "pinned");
    env.localModelPath = localRoot;
    const fetch = vi.spyOn(env, "fetch").mockRejectedValue(new Error("network must not be used"));

    const config = await withPinnedEmbeddingSource(env, cacheDir, () => AutoConfig.from_pretrained(MODEL_ID, {
      local_files_only: true,
      revision: REVISION,
    }));

    expect(config).toMatchObject({ num_hidden_layers: 3, hidden_size: 23 });
    expect(fetch).not.toHaveBeenCalled();
    expect(env.localModelPath).toBe(localRoot);
    expect(readdirSync(cacheDir).sort()).toEqual(["owner"]);
    writeConfig(join(localRoot, MODEL_ID), "mutated-old-local");
    const again = await withPinnedEmbeddingSource(env, cacheDir, () => AutoConfig.from_pretrained(MODEL_ID, {
      local_files_only: true,
      revision: REVISION,
    }));
    expect(again).toMatchObject({ num_hidden_layers: 3 });
    expect(readFileSync(join(localRoot, MODEL_ID, "config.json"), "utf8")).toContain("mutated-old-local");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a missing revision cache entry instead of falling back to local config", async () => {
    const root = fixtureDirectory();
    const cacheDir = join(root, "cache");
    const localRoot = join(root, "models");
    writeConfig(join(localRoot, MODEL_ID), "old-local");
    writeConfig(join(cacheDir, MODEL_ID, REVISION), "pinned");
    env.localModelPath = localRoot;
    const fetch = vi.spyOn(env, "fetch").mockRejectedValue(new Error("network must not be used"));

    await expect(withPinnedEmbeddingSource(env, cacheDir, () => AutoConfig.from_pretrained(MODEL_ID, {
      local_files_only: true,
      revision: OTHER_REVISION,
    }))).rejects.toThrow();

    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(cacheDir).sort()).toEqual(["owner"]);
  });

  it("serves the unpinned lookups of a local-only load from the pinned cache without network", async () => {
    const root = fixtureDirectory();
    const cacheDir = join(root, "cache");
    const pinnedDir = join(cacheDir, "owner/local-only", REVISION);
    writeConfig(pinnedDir, "pinned");
    writeFileSync(join(pinnedDir, "tokenizer_config.json"), JSON.stringify({ tokenizer_class: "BertTokenizer" }));
    writeFileSync(join(pinnedDir, "tokenizer.json"), JSON.stringify({
      version: "1.0", added_tokens: [], normalizer: null, pre_tokenizer: { type: "Whitespace" },
      post_processor: null, decoder: null,
      model: { type: "WordPiece", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: { "[UNK]": 0, hello: 1 } },
    }));
    const fetch = vi.spyOn(env, "fetch").mockRejectedValue(new Error("network must not be used"));

    await withPinnedEmbeddingSource(env, cacheDir, async () => {
      // As pipeline() does: no revision, cache_dir or local_files_only.
      expect(await AutoConfig.from_pretrained("owner/local-only")).toMatchObject({ num_hidden_layers: 3 });
      const tokenizer = await AutoTokenizer.from_pretrained("owner/local-only", { local_files_only: true, revision: REVISION });
      expect(tokenizer.encode("hello")).toEqual([1]);
      // Nothing but the pinned model's own metadata is served.
      for (const url of [
        "https://huggingface.co/other/model/resolve/main/config.json",
        "https://huggingface.co/owner/local-only/resolve/main/../config.json",
        "https://example.com/config.json",
      ]) expect((await env.fetch(url)).status).toBe(404);
    }, { model: "owner/local-only", revision: REVISION });

    expect(fetch).not.toHaveBeenCalled();
    expect(env.fetch).toBe(fetch);
  });

  it("preserves an offline caller policy on a revision cache miss", async () => {
    const root = fixtureDirectory();
    const cacheDir = join(root, "cache");
    const localRoot = join(root, "models");
    writeConfig(join(localRoot, MODEL_ID), "old-local");
    env.localModelPath = localRoot;
    env.allowRemoteModels = false;
    const fetch = vi.spyOn(env, "fetch").mockRejectedValue(new Error("network must not be used"));

    await expect(withPinnedEmbeddingSource(env, cacheDir, () => AutoConfig.from_pretrained(MODEL_ID, {
      revision: OTHER_REVISION,
    }))).rejects.toThrow();

    expect(fetch).not.toHaveBeenCalled();
    expect(env.allowRemoteModels).toBe(false);
    expect(env.localModelPath).toBe(localRoot);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it("restores the Transformers environment and removes its scratch root when loading fails", async () => {
    const root = fixtureDirectory();
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const beforeEntries = readdirSync(cacheDir);
    const before = { ...originalSourceState };

    await expect(withPinnedEmbeddingSource(env, cacheDir, async () => {
      expect(env.localModelPath).not.toBe(before.localModelPath);
      expect(readdirSync(env.localModelPath)).toEqual([]);
      throw new Error("synthetic loader failure");
    })).rejects.toThrow("synthetic loader failure");

    expect(sourceState()).toEqual(before);
    expect(env.localModelPath).toBe(before.localModelPath);
    expect(readdirSync(cacheDir)).toEqual(beforeEntries);
  });

  it("serializes overlapping loads so each sees its own empty local root", async () => {
    const root = fixtureDirectory();
    const firstCache = join(root, "first-cache");
    const secondCache = join(root, "second-cache");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const roots: string[] = [];
    const first = withPinnedEmbeddingSource(env, firstCache, async () => {
      roots.push(env.localModelPath);
      expect(readdirSync(env.localModelPath)).toEqual([]);
      await firstGate;
      return env.cacheDir;
    });
    const second = withPinnedEmbeddingSource(env, secondCache, async () => {
      roots.push(env.localModelPath);
      expect(readdirSync(env.localModelPath)).toEqual([]);
      return env.cacheDir;
    });

    await Promise.resolve();
    expect(roots).toHaveLength(1);
    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([firstCache, secondCache]);
    expect(roots).toHaveLength(2);
    expect(new Set(roots).size).toBe(2);
    expect(env.localModelPath).toBe(originalSourceState.localModelPath);
    expect(readdirSync(firstCache)).toEqual([]);
    expect(readdirSync(secondCache)).toEqual([]);
  });
});
