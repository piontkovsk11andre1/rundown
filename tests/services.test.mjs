import test from "node:test";
import assert from "node:assert/strict";
import { Runtime } from "../sources/index.mjs";

test("services share initialization within a runtime, retry failures and close once", async () => {
  let attempts = 0,
    closed = 0;
  const command = {
    name: "use",
    parameters: [],
    surfaces: ["*"],
    validate() {},
    handler: (_, context) =>
      context.service("test.service", async () => {
        if (++attempts === 1) throw Error("first initialization failed");
        return {
          close() {
            closed++;
          },
        };
      }),
  };
  const catalog = { commands: new Map([["use", command]]) };
  const a = new Runtime(catalog),
    b = new Runtime(catalog);
  await assert.rejects(a.invoke("use"), /first initialization failed/);
  const [first, second, other] = await Promise.all([
    a.invoke("use"),
    a.invoke("use"),
    b.invoke("use"),
  ]);
  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.equal(attempts, 3);
  await Promise.all([a.close(), a.close()]);
  assert.equal(closed, 1);
  await b.close();
  assert.equal(closed, 2);
});
