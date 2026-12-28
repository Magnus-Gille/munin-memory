import { afterEach, expect } from "vitest";

/**
 * Keep the test run on this machine. A test that reaches the real fetch for
 * another host gets a rejection, and then fails: product code usually catches
 * network errors, so the rejection alone would go unnoticed. A call left running
 * by an earlier test fails the next one, so the message names its likely origin.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const realFetch = globalThis.fetch;
const blocked: string[] = [];

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (LOCAL_HOSTS.has(url.hostname)) return realFetch(input, init);
  blocked.push(`${url.host} (from: ${expect.getState().currentTestName ?? "outside a test"})`);
  throw new Error(`Tests may not call ${url.host}; stub fetch instead`);
};

afterEach(() => {
  expect(blocked.splice(0), "calls to other hosts; stub fetch instead").toEqual([]);
});
