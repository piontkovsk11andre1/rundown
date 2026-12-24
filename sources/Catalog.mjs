import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { resourceDefinitions } from "./Knowledge.mjs";
import { projectPath } from "./Project.mjs";
import { resolveDocument, commandArtifact } from "./Loader.mjs";
import { problem, RundownError, processingError, location } from "./Error.mjs";
import { commandSchema } from "./Validation.mjs";
import { isDocumentSpecifier } from "./Paths.mjs";

/** Discover the nearest package's declared catalog; Connections remain explicit.
 * @param {string} cwd
 */
export function discover(cwd) {
  return pathToFileURL(projectPath(cwd, "commands"));
}

/** Merge MCP declarations within one connected catalog. Static checks use the
 * same resolver without evaluating a prompt or importing handler code. */
export function declarations() {
  /** @type {Map<string,import('./types.mjs').CatalogResource & {text:string}>} */ const resources =
    new Map();
  /** @type {Map<string,import('./types.mjs').CatalogPrompt>} */ const prompts =
    new Map();
  /** @param {Pick<import('./types.mjs').ParsedDocument,'url'|'resources'|'prompts'>} document */
  async function add(document) {
    for (const item of document.resources) {
      if (
        resources.has(item.uri) ||
        resourceDefinitions().some((r) => r.uri === item.uri)
      )
        throw problem(`Duplicate resource: ${item.uri}`, {
          url: document.url,
          source: "",
        });
      const file = resolveDocument(item.source, { baseURL: document.url });
      resources.set(item.uri, { ...item, text: await readFile(file, "utf8") });
    }
    for (const prompt of document.prompts) {
      if (prompts.has(prompt.name))
        throw problem(`Duplicate prompt: ${prompt.name}`, {
          url: document.url,
          source: "",
        });
      prompts.set(prompt.name, prompt);
    }
  }
  return { resources, prompts, add };
}

/** Assemble declarative definitions and callable handlers without invoking commands.
 * @param {string|URL} [specifier] @param {import('./types.mjs').LoadOptions} [options]
 */
export async function loadCommands(specifier, options = {}) {
  const entry = specifier ?? discover(options.cwd ?? process.cwd());
  const { resources, prompts, add } = declarations();
  /** @type {Map<string,import('./types.mjs').Command>} */
  const commands = new Map();
  const loaded = new Set();
  /** @type {string[]} */
  const chain = [];
  /** @param {string|URL} input @param {string|URL} [baseURL] @returns {Promise<void>} */
  async function visit(input, baseURL) {
    options.signal?.throwIfAborted();
    const url = resolveDocument(input, { ...options, baseURL });
    if (chain.includes(url.href))
      throw new RundownError(
        "RUNDOWN_CONNECTION_CYCLE",
        `Command connection cycle: ${[...chain, url.href].join(" -> ")}`,
        { status: 400 },
      );
    if (loaded.has(url.href)) return;
    chain.push(url.href);
    const { artifact, namespace } = await commandArtifact(url, options);
    const document = structuredClone(artifact.document);
    await add(document);
    for (const connection of document.connections) {
      if (!isDocumentSpecifier(connection.file))
        throw problem(
          "Connections require relative/absolute paths or explicit npm: exports",
          document,
          connection.position,
        );
      try {
        await visit(connection.file, url.href);
      } catch (cause) {
        throw processingError(cause, {
          ...location(
            document.url,
            document.source,
            connection.position?.start.offset ?? 0,
          ),
          relation: "processing",
        });
      }
    }
    for (const [index, member] of document.members.entries()) {
      const previous = commands.get(member.name);
      if (previous) {
        const error = problem(
          `Duplicate command ${member.name}; previously defined in ${previous.url}`,
          document,
          member.position,
        );
        error.locations.push(previous.location);
        throw error;
      }
      const contract = commandSchema(member);
      const handler = namespace[`__command${index}`];
      if (typeof handler !== "function")
        throw problem(
          `Missing compiled handler for ${member.name}`,
          document,
          member.position,
        );
      const error = problem("", document, member.position);
      commands.set(member.name, {
        name: member.name,
        description: member.description.trim(),
        parameters: member.parameters,
        returns: member.returns,
        surfaces: /** @type {import('./types.mjs').Command['surfaces']} */ (
          member.surfaces
        ),
        url: url.href,
        location: error.locations[0],
        handler: /** @type {import('./types.mjs').Command['handler']} */ (
          handler
        ),
        ...contract,
      });
    }
    chain.pop();
    loaded.add(url.href);
  }
  await visit(entry, options.baseURL);
  return Object.freeze({
    entry: resolveDocument(entry, options).href,
    resources,
    prompts,
    commands,
  });
}

/** @param {import('./types.mjs').Command} command @param {import('./types.mjs').Surface} surface */
export function permits(command, surface) {
  return command.surfaces.includes("*") || command.surfaces.includes(surface);
}

/** @param {import('./types.mjs').Command} command */
export function describe(command) {
  return {
    name: command.name,
    description: command.description,
    parameters: command.parameters,
    returns: command.returns,
    surfaces: command.surfaces,
    inputSchema: command.schema,
  };
}
