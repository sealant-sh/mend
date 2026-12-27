import {
  type ApiAuth,
  type ApiBody,
  type ApiField,
  type ApiOperation,
  type ApiOperationDetail,
  type ApiParameter,
  type ApiSurface,
  type FeatureRef,
  parseSource,
} from "./feature-catalogue.ts";
import type { CharterApi } from "./feature-map.ts";

/**
 * Reading an OpenAPI 3.1 document that was already validated: its operations, one operation in
 * full, and several documents as one. Pure, so it holds for a linked spec and a generated one.
 */

export type JsonObject = { readonly [key: string]: unknown };
export type OpenApiDocument = JsonObject;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objectAt = (value: unknown, key: string): JsonObject => {
  const found = isObject(value) ? value[key] : undefined;
  return isObject(found) ? found : {};
};
const listAt = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const found = isObject(value) ? value[key] : undefined;
  return Array.isArray(found) ? found : [];
};
const textAt = (value: unknown, key: string): string | null => {
  const found = isObject(value) ? value[key] : undefined;
  return typeof found === "string" && found.trim() !== "" ? found.trim() : null;
};

export const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
] as const;

/** The operation's feature: the id of a feature on the map. */
export const FEATURE_EXTENSION = "x-mend-feature";
/** The operation's handler, as `file:line`. */
export const SOURCE_EXTENSION = "x-mend-source";

const RPC_KINDS: ReadonlySet<CharterApi["kind"]> = new Set(["trpc", "graphql", "grpc"]);

export const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

/** What a local reference points at; null for one that leaves the document or finds nothing. */
export const atReference = (document: OpenApiDocument, reference: string): unknown => {
  if (reference === "#") return document;
  if (!reference.startsWith("#/")) return null;
  let node: unknown = document;
  for (const part of reference.slice(2).split("/")) {
    let key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    try {
      key = decodeURIComponent(key);
    } catch {
      // A key with a bare "%" is not URI-encoded: look it up as written.
    }
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isObject(node) && Object.hasOwn(node, key)) node = node[key];
    else return null;
  }
  return node ?? null;
};

/** The object a node stands for, its references followed; an empty one when they lead nowhere. */
const followed = (document: OpenApiDocument, node: unknown): JsonObject => {
  let current = node;
  for (let hops = 0; hops < 20; hops++) {
    if (!isObject(current)) return {};
    const reference = current["$ref"];
    if (typeof reference !== "string") return current;
    const { $ref: _reference, ...beside } = current;
    const target = atReference(document, reference);
    // What stands beside a reference adds to it (OpenAPI 3.1).
    current = isObject(target) ? { ...target, ...beside } : beside;
  }
  return {};
};

/** Every `$ref` in the document. */
export const referencesIn = (node: unknown): ReadonlySet<string> => {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (isObject(value)) {
      if (typeof value["$ref"] === "string") found.add(value["$ref"]);
      Object.values(value).forEach(walk);
    }
  };
  walk(node);
  return found;
};

export interface DocumentOperation {
  readonly path: string;
  readonly method: (typeof HTTP_METHODS)[number];
  readonly operation: JsonObject;
  readonly item: JsonObject;
}

export const operationsIn = (document: OpenApiDocument): ReadonlyArray<DocumentOperation> =>
  Object.entries(objectAt(document, "paths")).flatMap(([path, value]) => {
    const item = followed(document, value);
    return HTTP_METHODS.flatMap((method) => {
      const operation = item[method];
      return isObject(operation) ? [{ path, method, operation, item }] : [];
    });
  });

/** How an agent may name an operation: its operation id, or `POST /v1/refunds`. */
export const operationNames = ({ path, method, operation }: DocumentOperation) => {
  const id = textAt(operation, "operationId");
  return [`${method} ${path}`.toLowerCase(), ...(id === null ? [] : [id.toLowerCase()])];
};

/** The operations of a surface as the APIs view lists them. */
export const indexOperations = (
  surface: Pick<ApiSurface, "id" | "kind">,
  document: OpenApiDocument,
  feature: (id: string) => FeatureRef | null,
): ReadonlyArray<ApiOperation> => {
  const taken = new Set<string>();
  const rpc = RPC_KINDS.has(surface.kind);
  return operationsIn(document).map(({ path, method, operation }) => {
    const operationId = textAt(operation, "operationId");
    const own =
      operationId?.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") ||
      `${method}-${slug(path)}`;
    const base = `${surface.id}.${own}`;
    let id = base;
    for (let next = 2; taken.has(id); next++) id = `${base}-${next}`;
    taken.add(id);
    const source = textAt(operation, SOURCE_EXTENSION);
    const featureId = textAt(operation, FEATURE_EXTENSION);
    const [tag] = listAt(operation, "tags");
    return {
      id,
      method,
      path,
      name: rpc ? (operationId ?? (path.split(/[/#]/).at(-1) || path)) : path,
      rpc,
      tag: typeof tag === "string" && tag.trim() !== "" ? tag.trim() : "Other",
      summary: textAt(operation, "summary")?.slice(0, 240) ?? null,
      deprecated: operation["deprecated"] === true,
      feature: featureId === null ? null : feature(featureId),
      source: source === null ? null : parseSource(source),
    };
  });
};

// --- Schemas as rows, types and examples

const MAX_DEPTH = 4;
const MAX_FIELDS = 300;

const refName = (node: unknown): string | null => {
  const reference = isObject(node) ? node["$ref"] : undefined;
  return typeof reference === "string" ? (reference.split("/").at(-1) ?? null) : null;
};

/** A schema with its references followed and its `allOf` parts put together. */
const schemaOf = (
  document: OpenApiDocument,
  node: unknown,
  within: ReadonlyArray<string> = [],
): JsonObject => {
  const schema = followed(document, node);
  const reference = isObject(node) ? node["$ref"] : undefined;
  const inside = typeof reference === "string" ? [...within, reference] : within;
  // A part that is the schema itself adds nothing to it.
  const parts = listAt(schema, "allOf").filter(
    (part) => !isObject(part) || typeof part["$ref"] !== "string" || !inside.includes(part["$ref"]),
  );
  const { allOf: _parts, ...own } = schema;
  if (parts.length === 0) return own;
  return [...parts.map((part) => schemaOf(document, part, inside)), own].reduce<JsonObject>(
    (whole, part) => {
      const properties = { ...objectAt(whole, "properties"), ...objectAt(part, "properties") };
      const required = [...listAt(whole, "required"), ...listAt(part, "required")];
      return {
        ...whole,
        ...part,
        ...(Object.keys(properties).length === 0 ? {} : { properties }),
        ...(required.length === 0 ? {} : { required }),
      };
    },
    {},
  );
};

const typesOf = (schema: JsonObject): ReadonlyArray<string> => {
  const type = schema["type"];
  if (typeof type === "string") return [type];
  return Array.isArray(type) ? type.filter((each): each is string => typeof each === "string") : [];
};

const isNull = (schema: JsonObject) => {
  const types = typesOf(schema);
  return types.length === 1 && types[0] === "null";
};

/** The choices of a `oneOf` or `anyOf`, less the null one that only makes it nullable. */
const choicesOf = (document: OpenApiDocument, schema: JsonObject) => {
  const all = [...listAt(schema, "oneOf"), ...listAt(schema, "anyOf")].map((node) => ({
    node,
    schema: schemaOf(document, node),
  }));
  return {
    choices: all.filter((choice) => !isNull(choice.schema)),
    nullable: all.some((choice) => isNull(choice.schema)),
  };
};

const valuesOf = (schema: JsonObject): ReadonlyArray<string> => {
  const values = Array.isArray(schema["enum"])
    ? schema["enum"]
    : schema["const"] === undefined
      ? []
      : [schema["const"]];
  return values
    .filter((value) => value !== null)
    .slice(0, 40)
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
};

const typeWords = (document: OpenApiDocument, node: unknown, depth = 0): string => {
  if (node === true) return "any";
  const schema = schemaOf(document, node);
  const { choices, nullable } = choicesOf(document, schema);
  const orNull = (words: string) =>
    nullable || (typesOf(schema).includes("null") && typesOf(schema).length > 1)
      ? `${words} or null`
      : words;
  if (choices.length > 0) {
    const words = choices.map(
      (choice) =>
        refName(choice.node) ??
        textAt(choice.schema, "title") ??
        typeWords(document, choice.node, depth + 1),
    );
    return orNull([...new Set(words)].join(" or "));
  }
  if (valuesOf(schema).length > 0) return orNull("enum");
  const types = typesOf(schema).filter((type) => type !== "null");
  const type =
    types.join(" or ") ||
    (isObject(schema["properties"]) ? "object" : schema["items"] === undefined ? "any" : "array");
  if (type === "array") {
    return orNull(
      schema["items"] === undefined || depth > 3
        ? "array"
        : `array of ${typeWords(document, schema["items"], depth + 1)}`,
    );
  }
  const format = textAt(schema, "format");
  if (type === "object" && !isObject(schema["properties"])) {
    const values = schema["additionalProperties"];
    if (isObject(values) && depth <= 3)
      return orNull(`map of ${typeWords(document, values, depth + 1)}`);
  }
  return orNull(format === null ? type : `${type} (${format})`);
};

/** The schema an array holds, through arrays of arrays; the schema itself when it is no array. */
const elementOf = (document: OpenApiDocument, node: unknown): unknown => {
  let current = node;
  for (let hops = 0; hops < 4; hops++) {
    const schema = schemaOf(document, current);
    if (schema["items"] === undefined || !isObject(schema["items"])) return current;
    current = schema["items"];
  }
  return current;
};

const fieldsOf = (document: OpenApiDocument, root: unknown): ReadonlyArray<ApiField> => {
  const rows: ApiField[] = [];
  const row = (name: string, node: unknown, required: boolean, depth: number) => {
    const schema = schemaOf(document, node);
    rows.push({
      name,
      type: typeWords(document, node),
      required,
      description: textAt(schema, "description"),
      values: valuesOf(schema),
      depth,
    });
  };
  const children = (node: unknown, depth: number, seen: ReadonlyArray<string>) => {
    if (depth > MAX_DEPTH) return;
    const element = elementOf(document, node);
    const reference = isObject(element) ? element["$ref"] : undefined;
    // A schema that holds itself is listed once.
    if (typeof reference === "string" && seen.includes(reference)) return;
    const within = typeof reference === "string" ? [...seen, reference] : seen;
    const schema = schemaOf(document, element);
    const { choices } = choicesOf(document, schema);
    const [only] = choices;
    if (choices.length === 1 && only !== undefined) return children(only.node, depth, within);
    for (const [index, choice] of choices.entries()) {
      if (rows.length >= MAX_FIELDS) return;
      row(
        refName(choice.node) ?? textAt(choice.schema, "title") ?? `Option ${index + 1}`,
        choice.node,
        false,
        depth,
      );
      children(choice.node, depth + 1, within);
    }
    const required = listAt(schema, "required");
    for (const [name, value] of Object.entries(objectAt(schema, "properties"))) {
      if (rows.length >= MAX_FIELDS) return;
      row(name, value, required.includes(name), depth);
      children(value, depth + 1, within);
    }
  };
  children(root, 0, []);
  // A body that is no object still has a type to show.
  if (rows.length === 0 && root !== undefined) row("(body)", root, true, 0);
  return rows;
};

const FORMAT_EXAMPLES: Record<string, string> = {
  uuid: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "date-time": "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  email: "person@example.com",
  uri: "https://example.com",
  url: "https://example.com",
};

/**
 * A value of the schema's shape. A large schema gives its first properties and then only the
 * required ones, up to a number of values a person can still read.
 */
const exampleOf = (document: OpenApiDocument, root: unknown): unknown => {
  let left = 150;
  const make = (node: unknown, depth: number): unknown => {
    left -= 1;
    const schema = schemaOf(document, node);
    if (schema["example"] !== undefined) return schema["example"];
    const [example] = listAt(schema, "examples");
    if (example !== undefined) return example;
    if (schema["default"] !== undefined) return schema["default"];
    if (schema["const"] !== undefined) return schema["const"];
    const [value] = listAt(schema, "enum");
    if (value !== undefined) return value;
    const deep = depth > MAX_DEPTH || left <= 0;
    const [choice] = choicesOf(document, schema).choices;
    if (choice !== undefined) return deep ? null : make(choice.node, depth + 1);
    const [type] = typesOf(schema).filter((each) => each !== "null");
    if (type === "array" || schema["items"] !== undefined)
      return deep || schema["items"] === undefined ? [] : [make(schema["items"], depth + 1)];
    if (type === "object" || isObject(schema["properties"])) {
      const required = listAt(schema, "required");
      const made: Array<[string, unknown]> = [];
      for (const [name, property] of Object.entries(objectAt(schema, "properties"))) {
        if (deep || left <= 0) break;
        if (depth > 1 && !required.includes(name)) continue;
        if (schemaOf(document, property)["readOnly"] === true) continue;
        made.push([name, make(property, depth + 1)]);
      }
      return Object.fromEntries(made);
    }
    if (type === "integer" || type === "number") {
      const minimum = schema["minimum"];
      return typeof minimum === "number" ? minimum : 1;
    }
    if (type === "boolean") return true;
    if (type === "string") return FORMAT_EXAMPLES[textAt(schema, "format") ?? ""] ?? "string";
    return null;
  };
  return make(root, 0);
};

const exampleText = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");

/** A value as a query string carries it. */
const parameterText = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

/** The example the document gives: the media type's own, or the first of its named ones. */
const givenExample = (document: OpenApiDocument, media: JsonObject): unknown => {
  if (media["example"] !== undefined) return media["example"];
  const [first] = Object.values(objectAt(media, "examples"));
  return first === undefined ? undefined : followed(document, first)["value"];
};

const bodyOf = (document: OpenApiDocument, node: JsonObject): ApiBody | null => {
  const content = objectAt(node, "content");
  const contentType =
    Object.keys(content).find((type) => /[/+]json\b/i.test(type)) ?? Object.keys(content)[0];
  if (contentType === undefined) return null;
  const media = followed(document, content[contentType]);
  const { schema } = media;
  const given = givenExample(document, media);
  return {
    contentType,
    fields: schema === undefined ? [] : fieldsOf(document, schema),
    example:
      given !== undefined
        ? { text: exampleText(given), made: false }
        : schema === undefined || !/[/+]json\b/i.test(contentType)
          ? null
          : { text: exampleText(exampleOf(document, schema)), made: true },
  };
};

// --- One operation

const PARAMETER_PLACES = ["path", "query", "header", "cookie"] as const;

/** The operation's parameters, its own over the path's. */
const parameterNodes = (document: OpenApiDocument, { item, operation }: DocumentOperation) => {
  const byKey = new Map<string, JsonObject>();
  for (const node of [...listAt(item, "parameters"), ...listAt(operation, "parameters")]) {
    const parameter = followed(document, node);
    byKey.set(`${String(parameter["in"])}:${String(parameter["name"])}`, parameter);
  }
  return [...byKey.values()].flatMap((parameter) => {
    const name = textAt(parameter, "name");
    const place = PARAMETER_PLACES.find((each) => each === parameter["in"]);
    return name === null || place === undefined ? [] : [{ name, place, parameter }];
  });
};

const parametersOf = (
  document: OpenApiDocument,
  operation: DocumentOperation,
): ReadonlyArray<ApiParameter> =>
  parameterNodes(document, operation).map(({ name, place, parameter }) => {
    const schema = parameter["schema"];
    return {
      name,
      in: place,
      type: schema === undefined ? "string" : typeWords(document, schema),
      required: parameter["required"] === true || place === "path",
      description:
        textAt(parameter, "description") ?? textAt(schemaOf(document, schema), "description"),
      values: valuesOf(schemaOf(document, schema)),
      depth: 0,
    };
  });

const schemeWords = (scheme: JsonObject): string => {
  switch (scheme["type"]) {
    case "apiKey":
      return "API key";
    case "oauth2":
      return "OAuth 2";
    case "openIdConnect":
      return "OpenID Connect";
    case "mutualTLS":
      return "Client certificate";
    case "http": {
      const http = String(scheme["scheme"]).toLowerCase();
      return http === "bearer" ? "Bearer token" : http === "basic" ? "Basic" : `HTTP ${http}`;
    }
    default:
      return "Unknown";
  }
};

const securityOf = (document: OpenApiDocument, operation: JsonObject) => {
  const own = operation["security"] ?? document["security"];
  return Array.isArray(own) ? own.filter(isObject) : null;
};

const schemeNamed = (document: OpenApiDocument, name: string) =>
  followed(document, objectAt(objectAt(document, "components"), "securitySchemes")[name]);

const authOf = (
  document: OpenApiDocument,
  operation: JsonObject,
): ReadonlyArray<ReadonlyArray<ApiAuth>> | null =>
  securityOf(document, operation)?.map((requirement) =>
    Object.entries(requirement).map(([name, scopes]) => ({
      scheme: name,
      words: schemeWords(schemeNamed(document, name)),
      scopes: Array.isArray(scopes)
        ? scopes.filter((scope): scope is string => typeof scope === "string")
        : [],
    })),
  ) ?? null;

// Text from a spec is somebody else's, and this ends up in a shell: only the variables Mend names
// are ever outside single quotes.
const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const serverOf = (document: OpenApiDocument, { item, operation }: DocumentOperation) => {
  const [server] = [
    ...listAt(operation, "servers"),
    ...listAt(item, "servers"),
    ...listAt(document, "servers"),
  ];
  const url = textAt(server, "url") ?? "";
  const variables = objectAt(server, "variables");
  return url
    .replace(/\{([^}]+)\}/g, (whole, name: string) => textAt(variables[name], "default") ?? whole)
    .replace(/\/+$/, "");
};

const curlOf = (
  document: OpenApiDocument,
  operation: DocumentOperation,
  request: ApiBody | null,
): string => {
  const parameters = parameterNodes(document, operation);
  // A path may carry "#name" to tell apart operations that share an address (GraphQL).
  const path = (operation.path.split("#")[0] ?? "").replace(
    /\{([^}]+)\}/g,
    (_whole, name: string) => {
      const example = parameters.find((each) => each.place === "path" && each.name === name)
        ?.parameter["example"];
      return typeof example === "string" || typeof example === "number"
        ? encodeURIComponent(String(example))
        : // Not `{name}`, which curl reads as a set of choices and sends as `name`.
          `<${name}>`;
    },
  );
  const query = parameters
    .filter((each) => each.place === "query" && each.parameter["required"] === true)
    .map(({ name, parameter }) => {
      const example = parameter["example"] ?? exampleOf(document, parameter["schema"]);
      return `${encodeURIComponent(name)}=${encodeURIComponent(parameterText(example))}`;
    });
  const headers = parameters
    .filter((each) => each.place === "header" && each.parameter["required"] === true)
    .map(({ name }) => quoted(`${name}: <${name}>`));
  const server = serverOf(document, operation);
  const address = quoted(
    `${server.startsWith("http") ? server : server.replace(/^\/*/, "/").replace(/^\/$/, "")}${path}${query.length === 0 ? "" : `?${query.join("&")}`}`,
  );
  const [requirement] = securityOf(document, operation.operation) ?? [];
  const url = [server.startsWith("http") ? address : `"$BASE_URL"${address}`];
  for (const name of Object.keys(requirement ?? {})) {
    const scheme = schemeNamed(document, name);
    const parameter = textAt(scheme, "name") ?? name;
    if (scheme["type"] === "apiKey" && scheme["in"] === "header")
      headers.push(`${quoted(`${parameter}: `)}"$API_KEY"`);
    else if (scheme["type"] === "apiKey" && scheme["in"] === "cookie")
      headers.push(`${quoted(`Cookie: ${parameter}=`)}"$API_KEY"`);
    else if (scheme["type"] === "apiKey")
      url.push(
        `${quoted(`${query.length === 0 ? "?" : "&"}${encodeURIComponent(parameter)}=`)}"$API_KEY"`,
      );
    else if (scheme["type"] === "http" && String(scheme["scheme"]).toLowerCase() === "basic")
      headers.push(`'Authorization: Basic '"$API_CREDENTIALS"`);
    else if (scheme["type"] !== "mutualTLS") headers.push(`'Authorization: Bearer '"$API_TOKEN"`);
  }
  if (request !== null) headers.push(quoted(`Content-Type: ${request.contentType}`));
  return [
    `curl -X ${operation.method.toUpperCase()} ${url.join("")}`,
    ...headers.map((header) => `-H ${header}`),
    ...(request?.example == null ? [] : [`--data-raw ${quoted(request.example.text)}`]),
  ].join(" \\\n  ");
};

// Only these are ever used as keys of an object Mend builds: a spec is somebody else's text.
const COMPONENT_KINDS: ReadonlySet<string> = new Set([
  "schemas",
  "responses",
  "parameters",
  "examples",
  "requestBodies",
  "headers",
  "securitySchemes",
  "links",
  "callbacks",
  "pathItems",
]);

const componentsOf = (document: OpenApiDocument) =>
  Object.entries(objectAt(document, "components")).flatMap(([kind, named]) =>
    COMPONENT_KINDS.has(kind) && isObject(named) ? [{ kind, named }] : [],
  );

/** One operation with every component it reaches, as a document of its own. */
const operationDocument = (
  document: OpenApiDocument,
  { path, method, operation, item }: DocumentOperation,
): OpenApiDocument => {
  const kept: Record<string, Record<string, unknown>> = {};
  const parameters = item["parameters"];
  const own = { ...(parameters === undefined ? {} : { parameters }), [method]: operation };
  const pending = [...referencesIn(own)];
  for (const requirement of securityOf(document, operation) ?? [])
    for (const name of Object.keys(requirement))
      pending.push(`#/components/securitySchemes/${name}`);
  const seen = new Set<string>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const [, components, kind, name] = next.split("/");
    if (components !== "components" || kind === undefined || name === undefined) continue;
    if (!COMPONENT_KINDS.has(kind)) continue;
    const found = atReference(document, `#/components/${kind}/${name}`);
    if (found === null) continue;
    (kept[kind] ??= {})[name.replaceAll("~1", "/").replaceAll("~0", "~")] = found;
    pending.push(...referencesIn(found));
  }
  return {
    openapi: "3.1.0",
    info: document["info"],
    paths: { [path]: own },
    ...(Object.keys(kept).length === 0 ? {} : { components: kept }),
  };
};

/** One operation in full; null when the document has none there. */
export const describeOperation = (
  document: OpenApiDocument,
  kind: CharterApi["kind"],
  at: Pick<ApiOperation, "path" | "method">,
): ApiOperationDetail | null => {
  const found = operationsIn(document).find(
    (each) => each.path === at.path && each.method === at.method,
  );
  if (found === undefined) return null;
  const { operation } = found;
  const requestBody = followed(document, operation["requestBody"]);
  const request = bodyOf(document, requestBody);
  return {
    description: textAt(operation, "description"),
    auth: authOf(document, operation),
    parameters: parametersOf(document, found),
    request,
    requestRequired: requestBody["required"] === true,
    responses: Object.entries(objectAt(operation, "responses")).map(([status, node]) => {
      const response = followed(document, node);
      return {
        status,
        description: textAt(response, "description") ?? "",
        body: bodyOf(document, response),
      };
    }),
    curl: kind === "grpc" ? null : curlOf(document, found, request),
    schema: JSON.stringify(operationDocument(document, found), null, 2),
  };
};

// --- Several documents as one

const renamedReferences = (node: unknown, renames: ReadonlyMap<string, string>): unknown => {
  if (Array.isArray(node)) return node.map((each) => renamedReferences(each, renames));
  if (!isObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (key !== "$ref" || typeof value !== "string")
        return [key, renamedReferences(value, renames)];
      const [, components, kind, name, ...rest] = value.split("/");
      const renamed =
        components === "components" ? renames.get(`${kind ?? ""}/${name ?? ""}`) : undefined;
      return [
        key,
        renamed === undefined ? value : ["#/components", kind, renamed, ...rest].join("/"),
      ];
    }),
  );
};

/** `name`, or `joined` with a number if need be, when `name` is taken. */
const freeName = (taken: (name: string) => boolean, name: string, joined: string): string => {
  if (!taken(name)) return name;
  let next = joined;
  for (let copy = 2; taken(next); copy++) next = `${joined}_${copy}`;
  return next;
};

/**
 * Every surface's document as one OpenAPI 3.1 document. Two surfaces may use one name for
 * different things: a component, an operation id or a path that is taken gets its surface's id
 * added. What each surface says for all its operations (servers, security) moves onto them.
 */
export const mergeDocuments = (
  title: string,
  version: string,
  surfaces: ReadonlyArray<{ readonly id: string; readonly document: OpenApiDocument }>,
): OpenApiDocument => {
  const paths: Record<string, Record<string, unknown>> = {};
  const components: Record<string, Record<string, unknown>> = {};
  const tags = new Map<string, unknown>();
  const operationIds = new Set<string>();
  for (const { id, document } of surfaces) {
    const renames = new Map<string, string>();
    const schemes = new Map<string, string>();
    const added: Array<{ readonly kept: Record<string, unknown>; readonly name: string }> = [];
    for (const { kind, named } of componentsOf(document)) {
      const kept = (components[kind] ??= {});
      for (const [name, value] of Object.entries(named)) {
        // Shared only when it names nothing else, which could differ between the two.
        if (
          Object.hasOwn(kept, name) &&
          referencesIn(value).size === 0 &&
          JSON.stringify(kept[name]) === JSON.stringify(value)
        )
          continue;
        const as = freeName((each) => Object.hasOwn(kept, each), name, `${id}_${name}`);
        kept[as] = value;
        added.push({ kept, name: as });
        if (as !== name) {
          renames.set(`${kind}/${name}`, as);
          if (kind === "securitySchemes") schemes.set(name, as);
        }
      }
    }
    // Renamed once every name of the surface is settled, since its components name each other.
    if (renames.size > 0)
      for (const { kept, name } of added) kept[name] = renamedReferences(kept[name], renames);
    for (const tag of listAt(document, "tags")) {
      const name = textAt(tag, "name");
      if (name !== null && !tags.has(name)) tags.set(name, tag);
    }
    for (const [path, value] of Object.entries(objectAt(document, "paths"))) {
      const { servers: ownServers, ...item } = followed(document, value);
      const methods = HTTP_METHODS.filter((method) => isObject(item[method]));
      const next: Record<string, unknown> = { ...item };
      for (const method of methods) {
        const operation = objectAt(item, method);
        const security = securityOf(document, operation)?.map((requirement) =>
          Object.fromEntries(
            Object.entries(requirement).map(([name, scopes]) => [
              schemes.get(name) ?? name,
              scopes,
            ]),
          ),
        );
        const operationId = textAt(operation, "operationId");
        const as =
          operationId === null
            ? null
            : freeName((each) => operationIds.has(each), operationId, `${id}.${operationId}`);
        if (as !== null) operationIds.add(as);
        const servers = operation["servers"] ?? ownServers ?? document["servers"];
        next[method] = {
          ...operation,
          ...(as === null ? {} : { operationId: as }),
          ...(security === undefined ? {} : { security }),
          ...(servers === undefined ? {} : { servers }),
        };
      }
      const taken = paths[path];
      const clash =
        taken !== undefined &&
        (methods.some((method) => taken[method] !== undefined) ||
          JSON.stringify(taken["parameters"]) !== JSON.stringify(item["parameters"]));
      const at = clash ? `${path}#${id}` : path;
      const renamed = renamedReferences(next, renames);
      paths[at] = { ...paths[at], ...(isObject(renamed) ? renamed : {}) };
    }
  }
  return {
    openapi: "3.1.0",
    info: { title, version },
    ...(tags.size === 0 ? {} : { tags: [...tags.values()] }),
    paths,
    ...(Object.keys(components).length === 0 ? {} : { components }),
  };
};
