/**
 * Whether a value has the shape a schema of the API's document says (docs/api/openapi.json), as
 * `std.json.decode` reads it on the server: every required field present with its type, every
 * other field that is present with its type, and fields this version does not know ignored (a
 * newer server's). The document uses a small part of JSON Schema, all of which is read here:
 * `object` with `properties` and `required`, `array` with `items`, `string`, `integer`, `number`,
 * `boolean`, `null`, and a list of types (`["string", "null"]`).
 */

export interface Schema {
  readonly type?: string | ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: ReadonlyArray<string>;
  readonly items?: Schema;
  readonly $ref?: string;
}

const typeOk = (t: string, v: unknown): boolean => {
  switch (t) {
    case "object":
      return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array":
      return Array.isArray(v);
    case "string":
      return typeof v === "string";
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    default:
      // A type this version does not know: a newer document's. Taken as it is.
      return true;
  }
};

/** `null` when `v` conforms to `schema`; else where it does not, as `turns[2].ordinal: not an integer`. */
export const conforms = (v: unknown, schema: Schema, resolve: (ref: string) => Schema | undefined, at = ""): string | null => {
  if (schema.$ref !== undefined) {
    const target = resolve(schema.$ref);
    return target === undefined ? `${at || "the body"}: no schema ${schema.$ref}` : conforms(v, target, resolve, at);
  }
  const types = schema.type === undefined ? [] : typeof schema.type === "string" ? [schema.type] : schema.type;
  if (types.length > 0 && !types.some((t) => typeOk(t, v))) return `${at || "the body"}: not ${types.join(" or ")}`;
  if (Array.isArray(v) && schema.items !== undefined) {
    for (let i = 0; i < v.length; i += 1) {
      const why = conforms(v[i], schema.items, resolve, `${at}[${i}]`);
      if (why !== null) return why;
    }
  }
  if (typeof v === "object" && v !== null && !Array.isArray(v) && schema.properties !== undefined) {
    const o = v as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in o)) return `${at === "" ? "" : `${at}.`}${key}: missing`;
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (!(key in o)) continue;
      const why = conforms(o[key], sub, resolve, at === "" ? key : `${at}.${key}`);
      if (why !== null) return why;
    }
  }
  return null;
};
