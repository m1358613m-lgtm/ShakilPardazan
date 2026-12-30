#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const assert = require("node:assert/strict");

const html = fs.readFileSync("index.html", "utf8");
const scheduler = fs.readFileSync("cloudflare-scheduler/worker.js", "utf8");
const remoteScan = fs.readFileSync("scripts/remote-scan.cjs", "utf8");

const scriptStart = html.indexOf("<script>");
const scriptEnd = html.indexOf("</script>", scriptStart);
assert.ok(scriptStart >= 0 && scriptEnd > scriptStart, "Production inline script must exist.");
new Function(html.slice(scriptStart + "<script>".length, scriptEnd));

const familyStart = html.indexOf("const FAMILIES=");
const familyEnd = html.indexOf("\n};", familyStart) + 3;
assert.ok(familyStart >= 0 && familyEnd > familyStart, "FAMILIES definition must exist.");
const consensusStart = html.indexOf("function resolveFamilyConsensus(", familyEnd);
const scalpStart = html.indexOf("function scalpEntryAligned(", consensusStart);
const helpersEnd = html.indexOf("\n\nlet results", scalpStart);
assert.ok(consensusStart >= 0 && scalpStart > consensusStart && helpersEnd > scalpStart,
  "Pure consensus and SCALP gate helpers must exist.");

const runtime = new Function(
  html.slice(familyStart, familyEnd) + "\n" +
  html.slice(consensusStart, helpersEnd) +
  "\nreturn { FAMILIES, resolveFamilyConsensus, scalpEntryAligned };"
)();

assert.deepEqual(Object.keys(runtime.FAMILIES), ["VOLUME", "STRUCTURE", "TREND"]);
assert.equal(runtime.resolveFamilyConsensus({
  VOLUME: { direction: "LONG" },
  STRUCTURE: { direction: "LONG" },
  TREND: { direction: "LONG" }
}).ready, true, "All three aligned families must pass.");

const twoOfThree = runtime.resolveFamilyConsensus({
  VOLUME: { direction: "SHORT" },
  STRUCTURE: { direction: "SHORT" },
  TREND: { direction: "WAIT" }
});
assert.equal(twoOfThree.ready, false, "Two of three families must not pass.");
assert.equal(twoOfThree.familyCount, 2);

const conflict = runtime.resolveFamilyConsensus({
  VOLUME: { direction: "LONG" },
  STRUCTURE: { direction: "SHORT" },
  TREND: { direction: "LONG" }
});
assert.equal(conflict.ready, false, "Opposing family directions must block.");
assert.equal(conflict.conflict, true);

const missing = runtime.resolveFamilyConsensus({
  VOLUME: { direction: "LONG" },
  STRUCTURE: { direction: "LONG" },
  TREND: { direction: "OFF" }
});
assert.equal(missing.ready, false, "A disabled family must block consensus.");
assert.equal(missing.enoughActiveFamilies, false);

assert.equal(runtime.scalpEntryAligned("LONG", "LONG"), true);
assert.equal(runtime.scalpEntryAligned("SHORT", "SHORT"), true);
assert.equal(runtime.scalpEntryAligned("LONG", "SHORT"), false);
assert.equal(runtime.scalpEntryAligned("SHORT", "WAIT"), false);
assert.equal(runtime.scalpEntryAligned("WAIT", "WAIT"), false);

assert.match(html, /const requiredFamilies=3;/);
assert.match(html, /Precision Scalper خانواده مستقل نیست/);
assert.match(html, /دروازه ورود مستقل/);
assert.match(scheduler, /REQUIRED_FAMILIES = \["VOLUME", "STRUCTURE", "TREND"\]/);
assert.match(scheduler, /activeFamilyCount !== 3/);
assert.match(scheduler, /scalp_entry_direction_mismatch/);
assert.match(scheduler, /report\.schemaVersion !== 3/);
assert.match(remoteScan, /schemaVersion: 3/);
assert.match(remoteScan, /scalpDirection: x\.confirm\.scalpDirection/);

console.log("Three-family consensus tests: PASS");
console.log("SCALP entry-gate tests: PASS");
console.log("Scheduler/report schema alignment: PASS");
console.log("Production inline JavaScript syntax: PASS");
