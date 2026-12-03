import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hashTransferArchive,
  serializeTransferArchive,
  TRANSFER_SCHEMA_VERSION,
  type TransferArchive,
  validateTransferArchive,
} from "../src/extraction/archive";

function validArchive(): TransferArchive {
  return {
    manifest: {
      schema_version: TRANSFER_SCHEMA_VERSION,
      source_bank_id: "bank-1",
      archive_type: "documents",
      document_count: 1,
      fact_count: 1,
    },
    documents: [
      {
        id: "session-1",
        original_text: "original text",
        tags: ["base"],
        chunks: [{ chunk_index: 0, chunk_text: "chunk text" }],
        facts: [
          {
            text: "a fact",
            fact_type: "world",
            chunk_index: 0,
            context: "ctx",
            mentioned_at: null,
            occurred_start: null,
            occurred_end: null,
            entities: ["entity"],
            tags: ["base"],
            causal_relations: [],
          },
        ],
      },
    ],
  };
}

describe("validateTransferArchive", () => {
  it("accepts a well-formed archive", () => {
    expect(validateTransferArchive(validArchive())).toEqual([]);
  });

  it("rejects an unsupported schema version", () => {
    const archive = validArchive();
    archive.manifest.schema_version = 2;
    expect(validateTransferArchive(archive).join(" ")).toContain("schema_version");
  });

  it("rejects a fact that references a missing chunk", () => {
    const archive = validArchive();
    archive.documents[0]!.facts[0]!.chunk_index = 5;
    expect(validateTransferArchive(archive).join(" ")).toContain("does not reference a chunk");
  });

  it("accepts a fact without local context", () => {
    const archive = validArchive();
    delete archive.documents[0]!.facts[0]!.context;
    expect(validateTransferArchive(archive)).toEqual([]);
  });

  it("rejects a non-string context", () => {
    const archive = validArchive();
    (archive.documents[0]!.facts[0] as { context?: unknown }).context = 1;
    expect(validateTransferArchive(archive).join(" ")).toContain("context must be a string");
  });

  it("rejects non-contiguous chunk indices", () => {
    const archive = validArchive();
    archive.documents[0]!.chunks.push({ chunk_index: 3, chunk_text: "later" });
    expect(validateTransferArchive(archive).join(" ")).toContain("must be 1");
  });
});

const unzipPath = Bun.which("unzip");

describe("serializeTransferArchive", () => {
  it("is deterministic and prefixes the hash with sha256:", () => {
    const archive = validArchive();
    const first = serializeTransferArchive(archive);
    const second = serializeTransferArchive(archive);
    expect(first).toEqual(second);
    expect(hashTransferArchive(first)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("throws for an invalid archive", () => {
    const archive = validArchive();
    archive.documents = [];
    expect(() => serializeTransferArchive(archive)).toThrow("invalid transfer archive");
  });

  it.skipIf(!unzipPath)("writes a real zip with manifest.json and index-named documents", () => {
    const archive = validArchive();
    const bytes = serializeTransferArchive(archive);
    const dir = mkdtempSync(join(tmpdir(), "epimetheus-archive-"));
    const zipPath = join(dir, "import.zip");
    writeFileSync(zipPath, bytes);
    try {
      const listing = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" })
        .trim()
        .split("\n");
      expect(listing).toEqual(["manifest.json", "documents/000000.json"]);
      const manifest = JSON.parse(
        execFileSync("unzip", ["-p", zipPath, "manifest.json"], { encoding: "utf8" })
      );
      expect(manifest).toEqual(archive.manifest);
      const document = JSON.parse(
        execFileSync("unzip", ["-p", zipPath, "documents/000000.json"], { encoding: "utf8" })
      );
      expect(document).toEqual(archive.documents[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
