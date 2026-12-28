import { mkdirSync, mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { env as TransformersEnv } from "@huggingface/transformers";

type ModelSourceEnv = Pick<typeof TransformersEnv,
  "localModelPath" | "allowLocalModels" | "allowRemoteModels" | "cacheDir" |
  "useFSCache" | "useBrowserCache" | "useCustomCache" | "remoteHost" | "remotePathTemplate" | "fetch">;
const REMOTE_HOST = "https://huggingface.co/";
let sourceLoadQueue: Promise<void> = Promise.resolve();

/**
 * Stand-in for the Hub when only local files are allowed. pipeline() first looks
 * up config.json and tokenizer_config.json on "main" and ignores the caller's
 * revision, cache_dir and local_files_only while doing so. Those files are cached
 * under the pinned revision only, so answer from there.
 *
 * Everything else throws. A 404 would be remembered by Transformers for the life
 * of the process, and a missing tokenizer would load as a broken pipeline.
 */
function cachedHubFetch(cacheDir: string, pinned: { model: string; revision: string }): ModelSourceEnv["fetch"] {
  const base = `${REMOTE_HOST}${pinned.model}/resolve/main/`;
  return async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const file = ["config.json", "tokenizer_config.json"].find((name) => url === base + name);
    if (file === undefined) throw new Error(`Local-only embeddings: refused to fetch ${url}`);
    let content: Uint8Array<ArrayBuffer>;
    try {
      content = readFileSync(join(cacheDir, pinned.model, pinned.revision, file));
    } catch {
      throw new Error(`Local-only embeddings: ${file} of ${pinned.model} is not in the local cache`);
    }
    const ranged = new Headers(init?.headers).has("range");
    const response = ranged
      ? new Response(content.subarray(0, 1), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${content.byteLength}` },
      })
      : new Response(content, { headers: { "content-length": String(content.byteLength) } });
    // Not an instance of Response: Transformers would write that to its cache as "main".
    return {
      ok: true, status: response.status, headers: response.headers, body: response.body,
      arrayBuffer: () => response.arrayBuffer(),
    };
  };
}

/**
 * Transformers ignores revisions for local models, but rejects cache-only loads
 * when allowLocalModels=false. Give it a fresh empty local source root instead:
 * only the revision-scoped FileCache or pinned Hub URL can provide model files.
 * Serialize our loads because Transformers env is process-global.
 *
 * `localOnly` names the pinned model to serve without any network access. The
 * default cache is then empty too, so a "main" file left by an earlier online
 * load is never used; `load` must pass `cacheDir` as cache_dir itself.
 */
export async function withPinnedEmbeddingSource<T>(
  env: ModelSourceEnv,
  cacheDir: string,
  load: () => Promise<T>,
  localOnly?: { model: string; revision: string },
): Promise<T> {
  const previousLoad = sourceLoadQueue;
  let release!: () => void;
  sourceLoadQueue = new Promise<void>((resolve) => { release = resolve; });
  await previousLoad;
  const previous: ModelSourceEnv = {
    localModelPath: env.localModelPath, allowLocalModels: env.allowLocalModels,
    allowRemoteModels: env.allowRemoteModels, cacheDir: env.cacheDir,
    useFSCache: env.useFSCache, useBrowserCache: env.useBrowserCache,
    useCustomCache: env.useCustomCache, remoteHost: env.remoteHost,
    remotePathTemplate: env.remotePathTemplate, fetch: env.fetch,
  };
  let emptyRoot: string | undefined;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    emptyRoot = mkdtempSync(join(cacheDir, ".munin-empty-model-source-"));
    Object.assign(env, {
      localModelPath: emptyRoot, allowLocalModels: true,
      cacheDir, useFSCache: true, useBrowserCache: false, useCustomCache: false,
      remoteHost: REMOTE_HOST, remotePathTemplate: "{model}/resolve/{revision}/",
      ...(localOnly ? { cacheDir: emptyRoot, fetch: cachedHubFetch(cacheDir, localOnly) } : {}),
    });
    return await load();
  } finally {
    try {
      Object.assign(env, previous);
      // The model loader only reads this root. Never recursively remove content
      // if an unexpected writer has populated our private empty directory.
      if (emptyRoot !== undefined) rmdirSync(emptyRoot);
    } finally {
      release();
    }
  }
}
