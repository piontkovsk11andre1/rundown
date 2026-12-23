import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { invokeAcp } from "@p10i/rundown/acp";
import { Runtime } from "../sources/index.mjs";
const agent = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url))],
};
function setup(t, options, runtimeOptions) {
  const events = [],
    calls = [];
  const runtime = new Runtime(
    {
      commands: new Map([
        [
          "agent",
          {
            name: "agent",
            parameters: [],
            surfaces: ["*"],
            validate() {},
            handler: (_args, context) =>
              invokeAcp(context, agent, {
                prompt: "submit",
                record: (e) => events.push(e),
                terminal: "submit",
                callbacks: {
                  submit: {
                    inputSchema: {
                      type: "object",
                      properties: { text: { type: "string" } },
                      required: ["text"],
                    },
                    handler: ({ text }) => {
                      calls.push(text);
                      if (text === "bad") throw Error("Try again");
                      return text;
                    },
                  },
                },
                ...options,
              }),
          },
        ],
      ]),
    },
    runtimeOptions,
  );
  t.after(() => runtime.close());
  return { invoke: () => runtime.invoke("agent"), events, calls };
}
test("ACP accepts one terminal result through scoped MCP and ignores replayed history", async (t) => {
  const { invoke, events, calls } = setup(t, { sessionId: "fixture" });
  const result = await invoke();
  assert.equal(result.status, "accepted");
  assert.equal(result.value, "ok");
  assert.equal(result.sessionId, "fixture");
  assert.deepEqual(calls, ["bad", "ok"]);
  assert.deepEqual(
    events.filter((e) => e.type === "message").map((e) => e.text),
    ["visible"],
  );
  assert.equal(events.at(-1).status, "accepted");
});
test("live observation isolates content and emits session usage and tool metadata", async (t) => {
  const seen = [];
  const { invoke } = setup(
    t,
    { prompt: "no-result" },
    {
      observe: (e) => {
        seen.push(e);
        throw Error("offline");
      },
    },
  );
  assert.equal((await invoke()).status, "no-result");
  const fields = (type) =>
    seen.filter((e) => e.type === type).map((e) => e.attributes);
  assert.equal(fields("acp.session")[0].model, "fixture/fast");
  assert.equal(fields("acp.usage")[0].cost, 0.01);
  assert.equal(fields("acp.usage")[1].inputTokens, 5);
  assert.equal(fields("acp.usage")[1].cachedReadTokens, 0);
  assert.ok(fields("acp.tool")[1].durationMs >= 0);
  assert.equal(fields("acp.session.finished")[0].outcome, "no-result");
  assert.equal(fields("acp.prompt")[0].text, undefined);
  assert.doesNotMatch(JSON.stringify(seen), /visible|private/);
  const detailed = [];
  await setup(
    t,
    { prompt: "no-result" },
    {
      captureContent: true,
      observe: async (e) => {
        detailed.push(e);
        throw Error("offline");
      },
    },
  ).invoke();
  assert.equal(
    detailed.find((e) => e.type === "acp.message").attributes.text,
    "visible",
  );
  assert.doesNotMatch(JSON.stringify(detailed), /private/);
});
test("ACP selects the advertised model before prompting new and loaded sessions", async (t) => {
  for (const sessionId of [undefined, "fixture"])
    for (const [model, expected] of [
      [undefined, "fixture/fast:0"],
      ["fixture/fast", "fixture/fast:0"],
      ["fixture/full", "fixture/full:1"],
    ]) {
      const { invoke, events } = setup(t, {
        sessionId,
        model,
        prompt: "model-status",
      });
      await invoke();
      assert.equal(events.find((e) => e.type === "message").text, expected);
    }
});
test("ACP does not prompt after an unavailable, rejected or unconfirmed selection", async (t) => {
  for (const [sessionId, model] of [
    ["no-selector", "fixture/full"],
    [undefined, "unknown"],
    [undefined, "fixture/rejected"],
    [undefined, "fixture/ignored"],
  ]) {
    const { invoke, events } = setup(t, {
      sessionId,
      model,
      prompt: "model-status",
    });
    await assert.rejects(invoke, { code: "RUNDOWN_ACP_MODEL" });
    assert.ok(!events.some((e) => e.type === "prompt" || e.type === "message"));
  }
});
test("ACP distinguishes a normal turn without submission from disconnect", async (t) => {
  const { invoke } = setup(t, { prompt: "no-result" });
  assert.equal((await invoke()).status, "no-result");
  await assert.rejects(setup(t, { prompt: "disconnect" }).invoke(), {
    code: "RUNDOWN_ACP_DISCONNECTED",
  });
});
test("ACP deadline closes the invocation and records interruption", async (t) => {
  const { invoke, events } = setup(t, { prompt: "hang", timeoutMs: 250 });
  await assert.rejects(invoke, { code: "RUNDOWN_ACP_TIMEOUT" });
  assert.equal(events.at(-1).status, "timeout");
});

test("ACP refuses an unsupported MCP transport or colliding callback server", async (t) => {
  const extra = {
    name: "extra",
    type: "sse",
    url: "http://127.0.0.1:1",
    headers: [],
  };
  await assert.rejects(setup(t, { mcpServers: [extra] }).invoke(), {
    code: "RUNDOWN_ACP_CAPABILITY",
  });
  await assert.rejects(
    setup(t, {
      mcpServers: [{ ...extra, name: "rundown_callbacks" }],
    }).invoke(),
    { code: "RUNDOWN_ACP_INPUT" },
  );
});

test("ACP cancels a live session while an independent invocation completes", async (t) => {
  const ctrl = new AbortController();
  const hanging = setup(t, {
    signal: ctrl.signal,
    prompt: "hang",
    record: (e) => {
      if (e.type === "prompt") ctrl.abort();
    },
  });
  const other = setup(t, { prompt: "no-result" });
  await Promise.all([
    assert.rejects(hanging.invoke(), { code: "RUNDOWN_ACP_CANCELLED" }),
    other.invoke().then((result) => assert.equal(result.status, "no-result")),
  ]);
});
