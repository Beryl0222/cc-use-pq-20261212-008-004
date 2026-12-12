import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "examples", "scale-resume.js");
const MiB = 1024 * 1024;

test("24 MiB resumption stays under the 128 MiB RSS ceiling and matches continuous reads", { timeout: 120000 }, () => {
  const run = spawnSync(process.execPath, [script], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const summary = JSON.parse(run.stdout);
  assert.equal(summary.ok, true);
  assert.ok(summary.inputWithinCeiling, "total input must stay within the 24 MiB collection ceiling");
  assert.ok(summary.totalPhysicalInput <= 24 * MiB);
  assert.ok(summary.rssWithinCeiling, "peak RSS must stay within 128 MiB");
  assert.ok(summary.peakRssBytes <= 128 * MiB);
  assert.equal(summary.stations.length, 2);
  for (const station of summary.stations) {
    assert.equal(station.replayEqualsContinuous, true);
    assert.ok(station.recovered >= 1, "the split capture must be recovered once");
    assert.equal(station.records, station.padding + 8);
  }
  for (const receipt of summary.receipts) {
    assert.equal(receipt.equal, true);
  }
  // The combined workspace reads both stations under the collection budget.
  assert.equal(summary.combinedSources.length, 2);
  assert.ok(summary.totalLogicalBytes <= 24 * MiB);
});
