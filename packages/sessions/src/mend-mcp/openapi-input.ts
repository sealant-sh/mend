import {
  FEATURE_EXTENSION,
  HTTP_METHODS,
  isObject,
  mergeDocuments,
  type OpenApiDocument,
  operationsIn,
  referencesIn,
  atReference,
} from "@mend/domain/openapi";
import { upgrade } from "@scalar/openapi-upgrader";
import { validate } from "@scalar/openapi-validator";
import { Result } from "effect";
import { parse, stringify } from "yaml";

/** The most errors one refusal lists, so an agent can act on them. */
const MAX_ERRORS = 12;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const parsed = (input: unknown): Result.Result<unknown, string> => {
  if (typeof input !== "string") return Result.succeed(input);
  try {
    // JSON is YAML too. An alias bomb stops at the parser's own limit (100 aliases).
    return Result.succeed(parse(input, { logLevel: "silent" }));
  } catch (error) {
    return Result.fail(`The document is neither JSON nor YAML: ${reasonOf(error)}`);
  }
};

/**
 * An OpenAPI document as Mend keeps it, validated as 3.1. A 2.0 or 3.0 one is upgraded on the
 * way in; the file it was read from is never changed. Fails with words for the agent that sent it.
 */
export const readOpenApi = (input: unknown): Result.Result<OpenApiDocument, string> => {
  const read = parsed(input);
  if (Result.isFailure(read)) return Result.fail(read.failure);
  if (!isObject(read.success)) return Result.fail("The document is not an OpenAPI object.");
  const version = read.success["openapi"] ?? read.success["swagger"];
  if (typeof version !== "string" || !/^(?:2\.0|3\.[01](?:\.\d+)?)$/.test(version)) {
    return Result.fail(
      `Mend reads OpenAPI 3.1, 3.0 and Swagger 2.0; this document says ${JSON.stringify(version ?? null)}.`,
    );
  }
  let document: unknown;
  try {
    // The upgrade shares nodes with its input, so it gets a copy (also of YAML's aliased nodes).
    const copy: OpenApiDocument = JSON.parse(JSON.stringify(read.success));
    document = version.startsWith("3.1") ? copy : upgrade(copy, "3.1");
  } catch (error) {
    return Result.fail(`The document could not be upgraded to OpenAPI 3.1: ${reasonOf(error)}`);
  }
  if (!isObject(document)) return Result.fail("The document is not an OpenAPI object.");
  const checked = validate(document);
  if (!checked.valid) {
    const errors = checked.errors.map(({ path, message }) =>
      typeof path === "string" && path !== "" ? `${path}: ${message}` : message,
    );
    return Result.fail(
      [
        "The document is not valid OpenAPI 3.1:",
        ...errors.slice(0, MAX_ERRORS).map((error) => `- ${error}`),
        ...(errors.length > MAX_ERRORS ? [`- and ${errors.length - MAX_ERRORS} more`] : []),
      ].join("\n"),
    );
  }
  const references = [...referencesIn(document)];
  const outside = references.filter((reference) => !reference.startsWith("#"));
  if (outside.length > 0) {
    return Result.fail(
      `The document refers to other files (${outside.slice(0, 5).join(", ")}). Put them into one document and send it as \`openapi\`.`,
    );
  }
  const current = document;
  const missing = references.filter((reference) => atReference(current, reference) === null);
  if (missing.length > 0) {
    return Result.fail(
      `The document refers to parts it does not have: ${missing.slice(0, MAX_ERRORS).join(", ")}.`,
    );
  }
  return operationsIn(document).length === 0
    ? Result.fail("The document has no operations.")
    : Result.succeed(document);
};

/** A document with each operation as `change` returns it; null takes the operation out. */
export const mapOperations = (
  document: OpenApiDocument,
  change: (operation: ReturnType<typeof operationsIn>[number]) => OpenApiDocument | null,
): OpenApiDocument => {
  const byPath = Map.groupBy(operationsIn(document), (operation) => operation.path);
  return {
    ...document,
    paths: Object.fromEntries(
      [...byPath].flatMap(([path, operations]) => {
        const next: Record<string, unknown> = { ...operations[0]?.item };
        for (const operation of operations) {
          const changed = change(operation);
          if (changed === null) delete next[operation.method];
          else next[operation.method] = changed;
        }
        return HTTP_METHODS.some((method) => next[method] !== undefined) ? [[path, next]] : [];
      }),
    ),
  };
};

/** Operations added to a surface saved earlier, over the ones at the same method and path. */
export const addToDocument = (
  document: OpenApiDocument,
  added: OpenApiDocument,
): OpenApiDocument => {
  const section = (key: string) => {
    const [before, after] = [document[key], added[key]];
    return { ...(isObject(before) ? before : {}), ...(isObject(after) ? after : {}) };
  };
  const paths = section("paths");
  const before = document["paths"];
  for (const [path, item] of Object.entries(isObject(added["paths"]) ? added["paths"] : {})) {
    const existing = isObject(before) ? before[path] : undefined;
    if (isObject(existing) && isObject(item)) paths[path] = { ...existing, ...item };
  }
  const components = section("components");
  const [mine, theirs] = [document["components"], added["components"]];
  for (const [kind, named] of Object.entries(isObject(theirs) ? theirs : {})) {
    const existing = isObject(mine) ? mine[kind] : undefined;
    if (isObject(existing) && isObject(named)) components[kind] = { ...existing, ...named };
  }
  const tags = [document["tags"], added["tags"]].flatMap((list) =>
    Array.isArray(list) ? list.filter(isObject) : [],
  );
  const named = new Map(tags.map((tag) => [tag["name"], tag] as const));
  return {
    ...document,
    ...(named.size === 0 ? {} : { tags: [...named.values()] }),
    paths,
    ...(Object.keys(components).length === 0 ? {} : { components }),
  };
};

export const OPENAPI_FORMATS = ["json", "yaml"] as const;

/** The project's API surfaces as one OpenAPI 3.1 document, in the text it is exported as. */
export const exportOpenApi = (input: {
  readonly title: string;
  readonly version: string;
  readonly format: (typeof OPENAPI_FORMATS)[number];
  readonly surfaces: ReadonlyArray<{ readonly id: string; readonly document: OpenApiDocument }>;
}): string => {
  const [only] = input.surfaces;
  // One surface is exported as it is: there is nothing to put together.
  const document =
    only !== undefined && input.surfaces.length === 1
      ? only.document
      : mergeDocuments(input.title, input.version, input.surfaces);
  return input.format === "yaml"
    ? stringify(document, { aliasDuplicateObjects: false, lineWidth: 100 })
    : `${JSON.stringify(document, null, 2)}\n`;
};

export const withFeature = (operation: OpenApiDocument, feature: string | null) => {
  const { [FEATURE_EXTENSION]: _before, ...rest } = operation;
  return feature === null ? rest : { ...rest, [FEATURE_EXTENSION]: feature };
};
