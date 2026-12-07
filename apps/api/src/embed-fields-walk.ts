import { EmbedAllowed, MendApi } from "@mend/api-contracts";
import * as Context from "effect/Context";
import { HttpApi } from "effect/http-api";

/**
 * Every field of every answer an embed grant can get (docs/adr/0031): the success schemas of the
 * endpoints the contract marks `EmbedAllowed`, walked to their leaves. A named schema is listed
 * by its identifier, an unnamed struct by where it sits. `embed-fields.test.ts` pins a decision
 * for each one, so a field added to such an answer fails until someone says whether a grant may
 * read it.
 */
type Node = object;

const tagOf = (ast: Node): unknown => Reflect.get(ast, "_tag");
const listOf = (ast: Node, key: string): ReadonlyArray<Node> => {
  const value: unknown = Reflect.get(ast, key);
  return Array.isArray(value) ? value.filter((each): each is Node => typeof each === "object") : [];
};
const nameOf = (ast: Node): string | null => {
  const annotations: unknown = Reflect.get(ast, "annotations");
  if (typeof annotations !== "object" || annotations === null) return null;
  const identifier: unknown = Reflect.get(annotations, "identifier");
  return typeof identifier === "string" ? identifier : null;
};

export const walkFields = (root: Node, at: string, into: Map<string, Set<string>>): void => {
  const seen = new Set<Node>();
  const visit = (ast: Node, where: string): void => {
    if (seen.has(ast)) return;
    seen.add(ast);
    switch (tagOf(ast)) {
      case "Declaration": {
        const named = nameOf(ast) ?? where;
        for (const parameter of listOf(ast, "typeParameters")) visit(parameter, named);
        return;
      }
      case "Objects": {
        const fields = into.get(where) ?? new Set<string>();
        into.set(where, fields);
        for (const property of listOf(ast, "propertySignatures")) {
          const name: unknown = Reflect.get(property, "name");
          const type: unknown = Reflect.get(property, "type");
          if (typeof name !== "string" || typeof type !== "object" || type === null) continue;
          fields.add(name);
          visit(type, `${where}.${name}`);
        }
        return;
      }
      case "Arrays":
        for (const element of [...listOf(ast, "elements"), ...listOf(ast, "rest")])
          visit(element, `${where}[]`);
        return;
      case "Union":
        for (const member of listOf(ast, "types")) visit(member, where);
        return;
      case "Suspend": {
        const thunk: unknown = Reflect.get(ast, "thunk");
        if (typeof thunk === "function") {
          const resolved: unknown = thunk();
          if (typeof resolved === "object" && resolved !== null) visit(resolved, where);
        }
        return;
      }
      default:
        return;
    }
  };
  visit(root, at);
};

/** Each allowed endpoint's answer, walked: struct name (or place) to its fields. */
export const embedAnswerFields = (): ReadonlyMap<string, ReadonlySet<string>> => {
  const fields = new Map<string, Set<string>>();
  HttpApi.reflect(MendApi, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint, successes }) => {
      if (!Context.get(endpoint.annotations, EmbedAllowed)) return;
      for (const schemas of successes.values())
        for (const schema of schemas)
          walkFields(schema.ast, `${group.identifier}.${endpoint.identifier}`, fields);
    },
  });
  return fields;
};
