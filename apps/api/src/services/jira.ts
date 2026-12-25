import { JiraRejected, JiraUnavailable } from "@mend/api-contracts";
import type { JiraEpic, JiraIssue, JiraProject } from "@mend/domain/workbench";
import { Effect, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";

export interface JiraCredentials {
  readonly siteUrl: string;
  readonly email: string;
  readonly token: Redacted.Redacted;
}

export interface JiraSiteIdentity {
  readonly siteUrl: string;
  readonly siteName: string;
  readonly email: string;
  readonly accountName: string;
}

const MyselfPayload = Schema.Struct({
  accountId: Schema.optionalKey(Schema.String),
  displayName: Schema.optionalKey(Schema.String),
  emailAddress: Schema.optionalKey(Schema.String),
});

const ServerInfoPayload = Schema.Struct({
  serverTitle: Schema.optionalKey(Schema.String),
  baseUrl: Schema.optionalKey(Schema.String),
});

const ProjectSearchPayload = Schema.Struct({
  values: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      name: Schema.String,
      projectTypeKey: Schema.optionalKey(Schema.String),
    }),
  ),
});

const NamedItem = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
});

const SearchIssueNode = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  fields: Schema.Struct({
    summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
    description: Schema.optionalKey(Schema.Unknown),
    updated: Schema.optionalKey(Schema.NullOr(Schema.String)),
    issuetype: Schema.optionalKey(Schema.NullOr(NamedItem)),
    status: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          statusCategory: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                name: Schema.optionalKey(Schema.String),
                key: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
        }),
      ),
    ),
    priority: Schema.optionalKey(Schema.NullOr(NamedItem)),
    assignee: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          displayName: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
    parent: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          key: Schema.optionalKey(Schema.String),
          fields: Schema.optionalKey(
            Schema.Struct({
              summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
              issuetype: Schema.optionalKey(Schema.NullOr(NamedItem)),
            }),
          ),
        }),
      ),
    ),
    labels: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    components: Schema.optionalKey(Schema.NullOr(Schema.Array(NamedItem))),
  }),
});

const SearchJqlPayload = Schema.Struct({
  issues: Schema.Array(SearchIssueNode),
});

const escapeJqlString = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const readProp = (obj: object, key: string): unknown => Reflect.get(obj, key);

/** Flatten Jira Atlassian Document Format (ADF) or plain string descriptions into readable text. */
const extractDescription = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  const chunks: string[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 30 || node === null || typeof node !== "object") return;
    const rawType = readProp(node, "type");
    const type = typeof rawType === "string" ? rawType : "";
    const rawText = readProp(node, "text");
    const rawAttrs = readProp(node, "attrs");
    if (typeof rawText === "string") {
      chunks.push(rawText);
    } else if (type === "hardBreak") {
      chunks.push("\n");
    } else if (type === "mention" && rawAttrs !== null && typeof rawAttrs === "object") {
      const text = readProp(rawAttrs, "text");
      if (typeof text === "string") chunks.push(text);
    } else if (type === "inlineCard" && rawAttrs !== null && typeof rawAttrs === "object") {
      const url = readProp(rawAttrs, "url");
      if (typeof url === "string") chunks.push(url);
    }
    const rawContent = readProp(node, "content");
    if (Array.isArray(rawContent)) {
      for (const child of rawContent) {
        walk(child, depth + 1);
      }
      if (
        type === "paragraph" ||
        type === "heading" ||
        type === "listItem" ||
        type === "blockquote" ||
        type === "codeBlock"
      ) {
        chunks.push("\n");
      }
    }
  };
  walk(value, 0);
  const text = chunks
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text === "" ? null : text;
};

const basicAuthHeader = (email: string, token: Redacted.Redacted): string =>
  `Basic ${Buffer.from(`${email.trim()}:${Redacted.value(token).trim()}`).toString("base64")}`;

const jiraRequest = <A>(
  creds: JiraCredentials,
  input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly body?: unknown;
  },
  schema: Schema.Decoder<A>,
  failureMessage: string,
): Effect.Effect<A, JiraRejected | JiraUnavailable> =>
  Effect.gen(function* () {
    const base = creds.siteUrl.replace(/\/+$/, "");
    const { status, body } = yield* Effect.tryPromise({
      try: async (): Promise<{ readonly status: number; readonly body: unknown }> => {
        const response = await fetch(`${base}${input.path}`, {
          method: input.method,
          headers: {
            authorization: basicAuthHeader(creds.email, creds.token),
            accept: "application/json",
            ...(input.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
          signal: AbortSignal.timeout(12_000),
        });
        let parsed: unknown = null;
        try {
          parsed = await response.json();
        } catch {
          parsed = null;
        }
        return { status: response.status, body: parsed };
      },
      // Never retain request headers, email/token credentials, or raw fetch exceptions.
      catch: () => new JiraUnavailable({ message: failureMessage }),
    });

    if (status === 401 || status === 403) {
      return yield* new JiraRejected({
        message:
          "Jira refused these credentials. Check the site URL, Atlassian email, and API token.",
      });
    }
    if (status < 200 || status >= 300) {
      return yield* new JiraUnavailable({ message: failureMessage });
    }
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(() => new JiraUnavailable({ message: failureMessage })),
    );
  });

/** Jira Cloud REST API v3 client for validating credentials, listing projects/epics, and reading issues. */
export class JiraApi extends Context.Service<
  JiraApi,
  {
    readonly identity: (
      creds: JiraCredentials,
    ) => Effect.Effect<JiraSiteIdentity, JiraRejected | JiraUnavailable>;
    readonly projects: (
      creds: JiraCredentials,
    ) => Effect.Effect<ReadonlyArray<JiraProject>, JiraRejected | JiraUnavailable>;
    readonly epics: (
      creds: JiraCredentials,
      projectKey: string,
    ) => Effect.Effect<ReadonlyArray<JiraEpic>, JiraRejected | JiraUnavailable>;
    readonly issues: (
      creds: JiraCredentials,
      input: {
        readonly projectKey: string;
        readonly epicKey: string | null;
        readonly includeCompleted: boolean;
      },
    ) => Effect.Effect<ReadonlyArray<JiraIssue>, JiraRejected | JiraUnavailable>;
  }
>()("@mend/api-server/services/JiraApi") {
  static readonly layer: Layer.Layer<JiraApi> = Layer.succeed(JiraApi, {
    identity: (creds) =>
      Effect.gen(function* () {
        const myself = yield* jiraRequest(
          creds,
          { method: "GET", path: "/rest/api/3/myself" },
          MyselfPayload,
          "Jira did not answer when checking these credentials. Check the site URL and try again.",
        );
        const serverInfo = yield* jiraRequest(
          creds,
          { method: "GET", path: "/rest/api/3/serverInfo" },
          ServerInfoPayload,
          "Jira server info unavailable.",
        ).pipe(Effect.orElseSucceed(() => ({ serverTitle: undefined, baseUrl: undefined })));
        const hostname = new URL(creds.siteUrl).hostname;
        const title = serverInfo.serverTitle?.trim();
        const siteName = title && title.toLowerCase() !== "jira" ? title : hostname;
        return {
          siteUrl: creds.siteUrl,
          siteName,
          email: creds.email.trim(),
          accountName: myself.displayName?.trim() || creds.email.trim(),
        };
      }),
    projects: (creds) =>
      jiraRequest(
        creds,
        { method: "GET", path: "/rest/api/3/project/search?maxResults=100" },
        ProjectSearchPayload,
        "Jira could not list projects. Check your connection and API token.",
      ).pipe(
        Effect.map((data) =>
          data.values
            .map(
              (item): JiraProject => ({
                id: item.id,
                key: item.key,
                name: item.name,
                projectTypeKey: item.projectTypeKey ?? null,
              }),
            )
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      ),
    epics: (creds, projectKey) =>
      jiraRequest(
        creds,
        {
          method: "POST",
          path: "/rest/api/3/search/jql",
          body: {
            jql: `project = "${escapeJqlString(projectKey.trim())}" AND issuetype = Epic ORDER BY updated DESC`,
            maxResults: 100,
            fields: ["summary", "status"],
          },
        },
        SearchJqlPayload,
        "Jira could not list epics for this project.",
      ).pipe(
        Effect.map((data) =>
          data.issues.map(
            (node): JiraEpic => ({
              id: node.id,
              key: node.key,
              summary: node.fields.summary?.trim() || node.key,
              statusName: node.fields.status?.name ?? null,
            }),
          ),
        ),
      ),
    issues: (creds, { projectKey, epicKey, includeCompleted }) => {
      const clauses = [`project = "${escapeJqlString(projectKey.trim())}"`];
      if (epicKey !== null && epicKey.trim() !== "") {
        clauses.push(`parent = "${escapeJqlString(epicKey.trim())}"`);
      }
      if (!includeCompleted) {
        clauses.push("statusCategory != Done");
      }
      const jql = `${clauses.join(" AND ")} ORDER BY updated DESC`;
      const base = creds.siteUrl.replace(/\/+$/, "");
      return jiraRequest(
        creds,
        {
          method: "POST",
          path: "/rest/api/3/search/jql",
          body: {
            jql,
            maxResults: 100,
            fields: [
              "summary",
              "description",
              "status",
              "priority",
              "assignee",
              "labels",
              "issuetype",
              "components",
              "parent",
              "updated",
            ],
          },
        },
        SearchJqlPayload,
        "Jira could not load issues for this project.",
      ).pipe(
        Effect.map((data) =>
          data.issues.map((node): JiraIssue => {
            const parent = node.fields.parent ?? null;
            return {
              id: node.id,
              key: node.key,
              title: node.fields.summary?.trim() || node.key,
              description: extractDescription(node.fields.description),
              url: `${base}/browse/${encodeURIComponent(node.key)}`,
              issueType: node.fields.issuetype?.name ?? null,
              statusName: node.fields.status?.name ?? null,
              statusCategory: node.fields.status?.statusCategory?.name ?? null,
              priorityName: node.fields.priority?.name ?? null,
              assigneeName: node.fields.assignee?.displayName ?? null,
              epicKey: parent?.key ?? null,
              epicSummary: parent?.fields?.summary?.trim() || null,
              labels: [...(node.fields.labels ?? [])],
              components: (node.fields.components ?? [])
                .map((c) => c.name?.trim() ?? "")
                .filter((name) => name !== ""),
              updatedAt: node.fields.updated ?? "",
            };
          }),
        ),
      );
    },
  });
}
