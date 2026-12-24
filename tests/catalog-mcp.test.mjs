import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadCommands, Runtime } from "../sources/index.mjs";
import { createMcpServer } from "../sources/Mcp.mjs";

test("connected catalogs expose resources and render prompts only on request", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "Doc Name.md"), "Reference text");
  await writeFile(
    join(dir, "entry.md"),
    "# App\n\n## Connections\n\n| File | Description |\n| --- | --- |\n| ./extras.md | More |\n",
  );
  await writeFile(
    join(dir, "extras.md"),
    [
      "# Extras",
      "## Resources",
      "| Name | URI | Source | Description |\n| --- | --- | --- | --- |\n| Doc | app://doc | [File](Doc%20Name.md) | Reference |",
      "## Prompt: explain",
      "Explain a topic.",
      "### Parameters",
      "| Name | Type | Required | Description |\n| --- | --- | --- | --- |\n| topic | string | Yes | Topic |",
      "### Template",
      '```do-md\n{% doc.writeRaw(options.resource("app://doc") + ": " + data.topic); %}\n```',
    ].join("\n\n"),
  );
  const runtime = new Runtime(await loadCommands(join(dir, "entry.md")));
  const server = createMcpServer({ runtime }),
    client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
    await runtime.close();
  });
  assert.ok(
    (await client.listResources()).resources.some((r) => r.uri === "app://doc"),
  );
  assert.equal(
    (await client.readResource({ uri: "app://doc" })).contents[0].text,
    "Reference text",
  );
  assert.equal(
    (await client.listPrompts()).prompts[0].arguments[0].required,
    true,
  );
  await assert.rejects(
    client.getPrompt({ name: "explain" }),
    /Missing argument/,
  );
  await assert.rejects(
    client.getPrompt({
      name: "explain",
      arguments: { topic: "x", other: "y" },
    }),
    /Unknown argument/,
  );
  const p = await client.getPrompt({
    name: "explain",
    arguments: { topic: "{% data %}" },
  });
  assert.equal(p.messages[0].content.text, "Reference text: {% data %}");
});
