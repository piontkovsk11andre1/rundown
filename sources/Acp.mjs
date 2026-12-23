import { spawn } from "node:child_process";
import { normalizeTraceCarrier } from "./Observability.mjs";
import { Readable, Writable } from "node:stream";
import { isAbsolute } from "node:path";
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import { RundownError } from "./Error.mjs";

/** @param {string} code @param {string} message */
const failure = (code, message) =>
  new RundownError(`RUNDOWN_ACP_${code}`, message);

/** @param {import('./types.mjs').InvocationContext} context @param {import('./AcpTypes.mjs').AcpConnection} connection @param {import('./AcpTypes.mjs').AcpInvocation} input @returns {Promise<import('./AcpTypes.mjs').AcpResult>} */
export async function invokeAcp(context, connection, input) {
  return context.operation(
    "acp.session",
    input.model ? { "gen_ai.request.model": input.model } : {},
    async () => {
      const result = await turnSession(context, connection, input);
      context.observability.outcome(result.status);
      return result;
    },
  );
}

/** @param {import('./types.mjs').InvocationContext} context @param {import('./AcpTypes.mjs').AcpConnection} connection @param {import('./AcpTypes.mjs').AcpInvocation} input */
async function turnSession(context, connection, input) {
  if (
    input.model !== undefined &&
    (typeof input.model !== "string" || !input.model.trim())
  )
    throw failure("INPUT", "Expected a non-empty ACP model ID");
  if (
    !connection.command ||
    typeof input.prompt !== "string" ||
    !Object.hasOwn(input.callbacks, input.terminal)
  )
    throw failure(
      "INPUT",
      "Expected agent command, prompt and terminal callback",
    );
  const servers = input.mcpServers ?? [];
  const names = servers.map((s) => s.name);
  if (
    names.includes("rundown_callbacks") ||
    new Set(names).size !== names.length
  )
    throw failure("INPUT", "Duplicate or reserved MCP server name");
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 120000);
  const signal = AbortSignal.any([
    context.signal,
    timeout,
    ...(input.signal ? [input.signal] : []),
  ]);
  const cwd = input.cwd ?? context.workdir;
  if (!isAbsolute(cwd))
    throw failure("INPUT", "Expected absolute ACP workspace");
  /** @type {string|undefined} */ let sessionId;
  let active = false,
    accepted = false;
  /** @type {unknown} */ let value;
  const restore = context.observability.capture();
  /** @type {Map<string,{start:number,kind?:string}>} */
  const tools = new Map();
  /** @type {string|undefined} */ let diagnostic;
  /** @param {import('./AcpTypes.mjs').AcpEvent} e */
  const record = (e) => {
    restore(() => {
      const { text, type, ...fields } = e;
      context.observe(`acp.${type}`, {
        sessionId,
        ...fields,
        ...(context.observability.captureContent && text !== undefined
          ? { text }
          : {}),
      });
      // Session totals are samples, not per-turn deltas (including on resume).
      if (type === "usage") {
        try {
          for (const [key, n] of Object.entries(fields)) {
            if (typeof n === "number" && Number.isFinite(n))
              context.metrics
                .histogram(`acp.session.${key}`)
                .record(
                  n,
                  e.currency && key === "cost" ? { currency: e.currency } : {},
                );
          }
        } catch {
          /* A failed metrics provider must not interrupt the turn. */
        }
      }
    });
    try {
      input.record?.({ ...e, sessionId });
    } catch {
      diagnostic = "ACP recorder failed";
    }
  };
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let ackTimer;
  /** @type {()=>void} */ let acknowledge = () => {};
  const submitted = new Promise((resolve) => {
    acknowledge = () => {
      ackTimer = setTimeout(() => resolve(undefined), 250);
    };
  });
  const definitions = Object.fromEntries(
    Object.entries(input.callbacks).map(([name, def]) => [
      name,
      {
        ...def,
        /** @param {never} payload @param {import('./types.mjs').CallbackContext} ctx */
        async handler(payload, ctx) {
          if (!active || accepted || signal.aborted)
            throw failure(
              "CLOSED",
              "ACP callback is no longer accepting submissions",
            );
          try {
            const result = await def.handler(payload, {
              ...ctx,
              signal: AbortSignal.any([ctx.signal, signal]),
            });
            if (!active || signal.aborted || ctx.signal.aborted)
              throw failure("CLOSED", "ACP invocation ended during callback");
            if (name === input.terminal) {
              value = result;
              accepted = true;
              acknowledge();
            }
            record({ type: "callback", name, status: "accepted" });
            return name === input.terminal ? { accepted: true } : result;
          } catch (error) {
            record({ type: "callback", name, status: "rejected" });
            throw error;
          }
        },
      },
    ]),
  );
  let ending = "failed";
  try {
    signal.throwIfAborted();
    return await context.callbacks.with(
      definitions,
      { reporting: input.reporting },
      async (registration) => {
        const { mcp } = await registration.expose();
        const execution = await context.run(
          {
            /** @param {import('./types.mjs').ExecutionContext} execution */
            async run({ traceContext }) {
              signal.throwIfAborted();
              const child = spawn(connection.command, connection.args ?? [], {
                cwd,
                env: {
                  PATH: process.env.PATH,
                  ...connection.env,
                  ...(traceContext
                    ? {
                        RUNDOWN_TRACE_CONTEXT: JSON.stringify(
                          normalizeTraceCarrier(traceContext),
                        ),
                      }
                    : {}),
                },
                stdio: ["pipe", "pipe", "ignore"],
                windowsHide: true,
              });
              const closed = new Promise((resolve) =>
                child.once("close", resolve),
              );
              const disconnected = new Promise((_, reject) => {
                child.once("error", reject);
                closed.then(() =>
                  reject(failure("DISCONNECTED", "Agent disconnected")),
                );
              });
              /** @type {()=>void} */ let abort = () => {};
              const aborted = new Promise((_, reject) => {
                abort = () =>
                  reject(
                    timeout.aborted
                      ? failure("TIMEOUT", "ACP invocation timed out")
                      : failure("CANCELLED", "ACP invocation cancelled"),
                  );
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
              });
              let stopped = false;
              /** @type {ClientSideConnection|undefined} */ let client;
              /** @type {string|undefined} */ let stopReason;
              function check() {
                signal.throwIfAborted();
                if (stopped) throw failure("CLOSED", "Agent stopped");
              }
              async function turn() {
                const stream = ndJsonStream(
                  Writable.toWeb(child.stdin),
                  /** @type {Parameters<typeof ndJsonStream>[1]} */ (
                    /** @type {unknown} */ (Readable.toWeb(child.stdout))
                  ),
                );
                client = new ClientSideConnection(
                  () => ({
                    requestPermission: async () => ({
                      outcome: { outcome: "cancelled" },
                    }),
                    sessionUpdate: async (event) => {
                      if (!active || event.sessionId !== sessionId) return;
                      const u = event.update;
                      if (u.sessionUpdate === "usage_update")
                        record({
                          type: "usage",
                          contextUsed: u.used,
                          contextSize: u.size,
                          cost: u.cost?.amount,
                          currency: u.cost?.currency,
                        });
                      if (u.sessionUpdate === "plan")
                        record({ type: "plan", entries: u.entries.length });
                      if (u.sessionUpdate === "config_option_update") {
                        const model = u.configOptions.find(
                          (o) => o.category === "model" && o.type === "select",
                        );
                        if (model?.type === "select")
                          record({
                            type: "configuration",
                            model: model.currentValue,
                          });
                      }
                      if (
                        u.sessionUpdate === "agent_message_chunk" &&
                        u.content.type === "text"
                      )
                        record({ type: "message", text: u.content.text });
                      if (
                        u.sessionUpdate === "tool_call" ||
                        u.sessionUpdate === "tool_call_update"
                      ) {
                        const prior = tools.get(u.toolCallId);
                        const finished =
                          u.status === "completed" || u.status === "failed";
                        const kind = u.kind ?? prior?.kind;
                        if (finished) tools.delete(u.toolCallId);
                        else
                          tools.set(u.toolCallId, {
                            start: prior?.start ?? performance.now(),
                            kind,
                          });
                        record({
                          type: "tool",
                          toolCallId: u.toolCallId,
                          status: u.status ?? undefined,
                          name: kind,
                          durationMs:
                            finished && prior
                              ? performance.now() - prior.start
                              : undefined,
                        });
                      }
                    },
                  }),
                  stream,
                );
                const init = await client.initialize({
                  protocolVersion: PROTOCOL_VERSION,
                  clientCapabilities: {},
                });
                check();
                if (
                  init.protocolVersion !== PROTOCOL_VERSION ||
                  !init.agentCapabilities?.mcpCapabilities?.http
                )
                  throw failure(
                    "CAPABILITY",
                    "Agent must support the ACP protocol and HTTP MCP callbacks",
                  );
                if (connection.authMethod) {
                  if (
                    !init.authMethods?.some(
                      (m) => m.id === connection.authMethod,
                    )
                  )
                    throw failure(
                      "CAPABILITY",
                      "Authentication method unavailable",
                    );
                  await client.authenticate({
                    methodId: connection.authMethod,
                  });
                  check();
                }
                for (const s of servers)
                  if (
                    "type" in s &&
                    s.type === "sse" &&
                    !init.agentCapabilities.mcpCapabilities.sse
                  )
                    throw failure("CAPABILITY", "Agent lacks SSE MCP support");
                const params = {
                  cwd,
                  mcpServers: [
                    ...servers,
                    {
                      name: "rundown_callbacks",
                      type: /** @type {const} */ ("http"),
                      url: mcp.url,
                      headers: Object.entries(mcp.headers ?? {}).map(
                        ([name, value]) => ({ name, value }),
                      ),
                    },
                  ],
                };
                let session;
                if (input.sessionId) {
                  if (!init.agentCapabilities.loadSession)
                    throw failure("CAPABILITY", "Agent cannot resume sessions");
                  session = await client.loadSession({
                    ...params,
                    sessionId: input.sessionId,
                  });
                  sessionId = input.sessionId;
                } else {
                  session = await client.newSession(params);
                  sessionId = session.sessionId;
                }
                check();
                if (input.model !== undefined) {
                  const selectors = (session.configOptions ?? []).filter(
                    (o) => o.category === "model" && o.type === "select",
                  );
                  const selector = selectors[0];
                  if (selectors.length !== 1 || selector?.type !== "select")
                    throw failure(
                      "MODEL",
                      "Expected one advertised ACP model selector",
                    );
                  const available = selector.options.flatMap((o) =>
                    "group" in o ? o.options.map((v) => v.value) : [o.value],
                  );
                  const detail = `Requested model ${JSON.stringify(input.model)}; available: ${JSON.stringify(available)}`;
                  if (!available.includes(input.model))
                    throw failure("MODEL", detail);
                  if (selector.currentValue !== input.model) {
                    let response;
                    try {
                      response = await client.setSessionConfigOption({
                        sessionId,
                        configId: selector.id,
                        value: input.model,
                      });
                    } catch (cause) {
                      check();
                      throw new RundownError(
                        "RUNDOWN_ACP_MODEL",
                        `Agent failed to select model. ${detail}`,
                        { cause },
                      );
                    }
                    check();
                    if (
                      !response.configOptions.some(
                        (o) =>
                          o.id === selector.id &&
                          o.type === "select" &&
                          o.currentValue === input.model,
                      )
                    )
                      throw failure(
                        "MODEL",
                        `Agent did not confirm selection. ${detail}`,
                      );
                  }
                }
                active = true;
                const selected = session.configOptions?.find(
                  (o) => o.category === "model" && o.type === "select",
                );
                record({
                  type: "session",
                  agentName: init.agentInfo?.name,
                  agentVersion: init.agentInfo?.version,
                  model:
                    input.model ??
                    (selected?.type === "select"
                      ? selected.currentValue
                      : undefined),
                  status: input.sessionId ? "resumed" : "new",
                });
                record({ type: "prompt", text: input.prompt });
                const response = await client.prompt({
                  sessionId,
                  prompt: [{ type: "text", text: input.prompt }],
                });
                if (stopped) return;
                stopReason = response.stopReason;
                const usage = response.usage;
                if (usage)
                  record({
                    type: "usage",
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    totalTokens: usage.totalTokens,
                    cachedReadTokens: usage.cachedReadTokens ?? undefined,
                    cachedWriteTokens: usage.cachedWriteTokens ?? undefined,
                  });
              }
              try {
                await Promise.race([turn(), submitted, aborted, disconnected]);
              } catch (error) {
                if (!accepted) {
                  if (
                    error instanceof Error &&
                    error.message === "ACP connection closed"
                  )
                    throw failure("DISCONNECTED", "Agent disconnected");
                  throw error;
                }
                diagnostic = "Agent interrupted after accepted submission";
              } finally {
                active = false;
                stopped = true;
                clearTimeout(ackTimer);
                signal.removeEventListener("abort", abort);
                if (sessionId && !stopReason)
                  client?.cancel({ sessionId }).catch(() => {});
                child.stdin.end();
                child.kill();
                const kill = setTimeout(() => {
                  child.kill("SIGKILL");
                  child.stdin.destroy();
                  child.stdout.destroy();
                }, 500);
                try {
                  await closed;
                } finally {
                  clearTimeout(kill);
                }
              }
              return {
                status: accepted
                  ? /** @type {const} */ ("accepted")
                  : /** @type {const} */ ("no-result"),
                sessionId: sessionId ?? "",
                ...(accepted ? { value } : {}),
                ...(stopReason ? { stopReason } : {}),
                ...(diagnostic ? { diagnostic } : {}),
              };
            },
          },
          { cwd, signal },
        );
        ending = execution.status;
        return execution;
      },
    );
  } catch (error) {
    ending = timeout.aborted
      ? "timeout"
      : signal.aborted
        ? "cancelled"
        : "failed";
    throw error;
  } finally {
    active = false;
    record({ type: "end", status: ending });
  }
}
