/**
 * Host-metadata tests for the codemode loader.
 *
 * The loader must never infer the selected host's identity from the imported
 * API. A manifest that cannot be read or parsed fails closed with the underlying
 * error, so an unverifiable or mixed install cannot look "supported".
 */

import { beforeEach, describe, expect, it, mock } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { setupTempAgentDir } from "../fixtures";

setupTempAgentDir("live-extraction-codemode-loader");

const manifest = join(getPackageDir(), "package.json");
const originalReadFile = fs.readFile;
const fsExports = { ...fs };
type ManifestMode = "ok" | "unreadable" | "corrupt" | "no-version";
let mode: ManifestMode = "ok";
let manifestReads = 0;

mock.module("node:fs/promises", () => ({
  ...fsExports,
  readFile: (path: string, ...args: unknown[]) => {
    if (path !== manifest) {
      return (originalReadFile as (...callArgs: never[]) => unknown)(
        path as never,
        ...(args as never[])
      );
    }
    manifestReads += 1;
    if (mode === "unreadable") {
      return Promise.reject(
        Object.assign(new Error("host manifest unavailable"), { code: "EACCES" })
      );
    }
    if (mode === "corrupt") return Promise.resolve("{ not json");
    if (mode === "no-version") return Promise.resolve(JSON.stringify({ name: "host" }));
    return (originalReadFile as (...callArgs: never[]) => unknown)(
      path as never,
      ...(args as never[])
    );
  },
}));

async function loadFresh(): Promise<
  { resolved: unknown; error?: undefined } | { resolved?: undefined; error: unknown }
> {
  const loader = await import("../../src/live-extraction/codemode-loader");
  loader.resetHostCodemodeLoaderForTests();
  try {
    return { resolved: await loader.loadHostCodemode() };
  } catch (error) {
    return { error };
  } finally {
    loader.resetHostCodemodeLoaderForTests();
  }
}

describe("host manifest", () => {
  beforeEach(() => {
    mode = "ok";
    manifestReads = 0;
  });

  it("fails closed when the selected package.json cannot be read", async () => {
    mode = "unreadable";
    const result = await loadFresh();
    expect(manifestReads).toBe(1);
    expect(result.resolved).toBeUndefined();
    expect(String(result.error)).toContain("cannot read");
    expect(String(result.error)).toContain(manifest);
    expect(String(result.error)).toContain("EACCES");
    expect(String(result.error)).toContain("host manifest unavailable");
    // No executor is returned, so no script can run on a guessed identity.
    expect(result.resolved).toBeUndefined();
  });

  it("fails closed when the selected package.json is not valid JSON", async () => {
    mode = "corrupt";
    const result = await loadFresh();
    expect(manifestReads).toBe(1);
    expect(result.resolved).toBeUndefined();
    expect(String(result.error)).toContain("cannot parse");
    expect(String(result.error)).toContain(manifest);
  });

  it("fails closed when the manifest has no version", async () => {
    mode = "no-version";
    const result = await loadFresh();
    expect(manifestReads).toBe(1);
    expect(result.resolved).toBeUndefined();
    expect(String(result.error)).toContain("cannot read a version");
    expect(String(result.error)).toContain(manifest);
  });

  it("still loads the real host after a metadata failure", async () => {
    mode = "unreadable";
    expect((await loadFresh()).resolved).toBeUndefined();
    mode = "ok";
    const result = await loadFresh();
    expect(typeof result.resolved).toBe("function");
  });
});
