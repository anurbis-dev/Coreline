import { test } from "node:test";
import assert from "node:assert/strict";
import { costMinor, fromMinor, minorText, minorUnits, rateUnits, sumAmounts, toMinor } from "./money.ts";

test("minor units come from the currency", () => {
  assert.equal(minorUnits("USD"), 2);
  assert.equal(minorUnits("JPY"), 0);
  assert.equal(minorUnits("BHD"), 3);
  assert.equal(minorUnits("XXQ"), 2);
});

test("rates parse to ten-thousandths exactly", () => {
  assert.equal(rateUnits("62.5000"), 625000n);
  assert.equal(rateUnits("0.0001"), 1n);
  assert.equal(rateUnits(62.5), 625000n);
  assert.equal(rateUnits(0.1), 1000n);
  assert.equal(rateUnits("1.23456"), null);
  assert.equal(rateUnits("abc"), null);
  assert.equal(rateUnits(Number.NaN), null);
});

test("cost: seconds × hourly rate, rounded half away from zero", () => {
  // 1 h 30 min at 62.50 / h = 93.75
  assert.equal(costMinor({ seconds: 5400, rate: rateUnits("62.5")!, unit: "hour", hoursPerDay: 8, decimals: 2 }), 9375n);
  // 1 s at 10 / h = 0.002777… → 0.00
  assert.equal(costMinor({ seconds: 1, rate: rateUnits("10")!, unit: "hour", hoursPerDay: 8, decimals: 2 }), 0n);
  // 18 s at 1 / h = 0.005 → 0.01 (half away from zero)
  assert.equal(costMinor({ seconds: 18, rate: rateUnits("1")!, unit: "hour", hoursPerDay: 8, decimals: 2 }), 1n);
  // a day rate of 400 over 7.5 h days: 3 h = 160
  assert.equal(costMinor({ seconds: 3 * 3600, rate: rateUnits("400")!, unit: "day", hoursPerDay: 7.5, decimals: 2 }), 16000n);
  // JPY, no minor unit: 1 h at 3333.3333 → 3333
  assert.equal(costMinor({ seconds: 3600, rate: rateUnits("3333.3333")!, unit: "hour", hoursPerDay: 8, decimals: 0 }), 3333n);
});

test("float sums are exact in minor units", () => {
  assert.equal(sumAmounts([0.1, 0.2], 2), 0.3);
  assert.equal(sumAmounts(["1234.50", 0.05, null, undefined], 2), 1234.55);
  assert.equal(sumAmounts(Array(1000).fill(0.01), 2), 10);
  assert.equal(toMinor(-1.005, 2), -101n);
  assert.equal(toMinor("12", 2), 1200n);
  assert.equal(minorText(-5n, 2), "-0.05");
  assert.equal(fromMinor(123456n, 2), 1234.56);
  assert.equal(minorText(7n, 0), "7");
});
