import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DAILY_POINTS, openIdentityStore } from "../src/identity.js";

const DAY = "2026-12-10";

test("allowances, charges, the report and the price list", async () => {
  const identity = openIdentityStore(":memory:", {
    now: () => "2026-12-10T00:00:00.000Z",
  });
  const alice = await identity.createUser({
    email: "alice@example.com",
    displayName: "Alice",
    passwordHash: "unused",
  });
  const bob = await identity.createUser({
    email: "bob@example.com",
    displayName: "Bob",
    passwordHash: "unused",
  });

  assert.equal(await identity.dailyAllowance(alice.id), DEFAULT_DAILY_POINTS);
  await identity.setDailyAllowance(alice.id, 50, "admin");
  assert.equal(await identity.dailyAllowance(alice.id), 50);

  const charge = (userId: string, points: number) =>
    identity.charge({
      userId,
      day: DAY,
      provider: "p1",
      model: "m1",
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      points,
    });
  await charge(alice.id, 7);
  await charge(bob.id, 3);
  assert.equal(await identity.usedPoints(alice.id, DAY), 7);
  assert.equal(await identity.companyPoints(DAY), 10);

  const report = await identity.usageReport(DAY);
  assert.equal(report.length, 2);
  assert.equal(report.find((row) => row.userId === alice.id)?.points, 7);
  assert.equal(report.find((row) => row.userId === alice.id)?.inputTokens, 1000);

  assert.deepEqual(await identity.priceFor("p1", "m1"), { input: 1, output: 1 });
  await identity.setPrice("p1", "m1", 2, 5);
  assert.deepEqual(await identity.priceFor("p1", "m1"), { input: 2, output: 5 });
  assert.deepEqual(await identity.listPrices(), [
    { provider: "p1", model: "m1", input: 2, output: 5 },
  ]);
  identity.close();
});
