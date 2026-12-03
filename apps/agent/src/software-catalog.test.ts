import { test } from "node:test";
import assert from "node:assert/strict";
import { KNOWN_SOFTWARE } from "@coreline/shared";
import { CATALOG } from "./software.ts";

// The web admin panel offers the programs of the shared list (ADR-0051); detection must know the same ones.
test("the detection catalog and the shared list of known software agree", () => {
  assert.deepEqual(Object.keys(CATALOG).sort(), Object.keys(KNOWN_SOFTWARE).sort());
  for (const [key, entry] of Object.entries(CATALOG)) assert.equal(entry.label, KNOWN_SOFTWARE[key]?.label, key);
});
