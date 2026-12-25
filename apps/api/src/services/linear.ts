import { LinearRejected, LinearUnavailable } from "@mend/api-contracts";
import type {
  LinearInitiative,
  LinearIssue,
  LinearProject,
  LinearTeam,
} from "@mend/domain/workbench";
import { Effect, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";

export interface LinearWorkspaceIdentity {
  readonly id: string;
  readonly name: string;
  readonly urlKey: string;
}

const GraphQLErrorItem = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  extensions: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
    }),
  ),
});

const GraphQLEnvelope = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Array(GraphQLErrorItem)),
});

const OrgIdentityData = Schema.Struct({
  organization: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    urlKey: Schema.String,
  }),
});

const TeamsData = Schema.Struct({
  teams: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        key: Schema.String,
        name: Schema.String,
      }),
    ),
  }),
});

const TeamProjectsData = Schema.Struct({
  team: Schema.NullOr(
    Schema.Struct({
      projects: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            state: Schema.NullOr(Schema.String),
            description: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    }),
  ),
});

const InitiativesData = Schema.Struct({
  initiatives: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        status: Schema.optionalKey(Schema.NullOr(Schema.String)),
        description: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
});

const IssueNode = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  url: Schema.String,
  priority: Schema.Number,
  priorityLabel: Schema.String,
  updatedAt: Schema.String,
  state: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
    }),
  ),
  assignee: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
    }),
  ),
  labels: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
      }),
    ),
  }),
});

const IssuesData = Schema.Struct({
  issues: Schema.Struct({
    nodes: Schema.Array(IssueNode),
  }),
});

const ORG_QUERY = `
  query MendLinearOrg {
    organization {
      id
      name
      urlKey
    }
  }
`;

const TEAMS_QUERY = `
  query MendLinearTeams {
    teams(first: 100) {
      nodes {
        id
        key
        name
      }
    }
  }
`;

const TEAM_PROJECTS_QUERY = `
  query MendLinearTeamProjects($teamId: String!) {
    team(id: $teamId) {
      projects(first: 100) {
        nodes {
          id
          name
          state
          description
        }
      }
    }
  }
`;

const INITIATIVES_QUERY = `
  query MendLinearInitiatives {
    initiatives(first: 50) {
      nodes {
        id
        name
        status
        description
      }
    }
  }
`;

const TEAM_ISSUES_QUERY = `
  query MendLinearIssues($filter: IssueFilter!) {
    issues(first: 100, orderBy: updatedAt, filter: $filter) {
      nodes {
        id
        identifier
        title
        description
        url
        priority
        priorityLabel
        updatedAt
        state {
          name
          type
        }
        assignee {
          name
        }
        labels(first: 10) {
          nodes {
            name
          }
        }
      }
    }
  }
`;

const graphql = <A>(
  token: Redacted.Redacted,
  query: string,
  variables: Record<string, unknown>,
  schema: Schema.Decoder<A>,
  failureMessage: string,
): Effect.Effect<A, LinearRejected | LinearUnavailable> =>
  Effect.gen(function* () {
    const { status, body } = yield* Effect.tryPromise({
      try: async (): Promise<{ readonly status: number; readonly body: unknown }> => {
        const response = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            // Linear personal API keys (`lin_api_...`) are sent directly in Authorization without Bearer.
            authorization: Redacted.value(token).trim(),
            "content-type": "application/json",
          },
          body: JSON.stringify({ query, variables }),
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
      // Never retain a request, headers, token or raw fetch exception.
      catch: () => new LinearUnavailable({ message: failureMessage }),
    });

    if (status === 401 || status === 403) {
      return yield* new LinearRejected({
        message: "Linear refused this API key. Check that it is active and has read access.",
      });
    }
    const envelope = Schema.decodeUnknownOption(GraphQLEnvelope)(body);
    if (envelope._tag === "Some" && envelope.value.errors && envelope.value.errors.length > 0) {
      const authError = envelope.value.errors.some(
        (err) =>
          err.extensions?.code === "AUTHENTICATION_ERROR" ||
          err.extensions?.code === "FORBIDDEN" ||
          /authentication|unauthorized/i.test(err.message ?? ""),
      );
      if (authError) {
        return yield* new LinearRejected({
          message: "Linear refused this API key. Check that it is active and has read access.",
        });
      }
      return yield* new LinearUnavailable({ message: failureMessage });
    }
    if (status < 200 || status >= 300 || envelope._tag === "None") {
      return yield* new LinearUnavailable({ message: failureMessage });
    }
    return yield* Schema.decodeUnknownEffect(schema)(envelope.value.data).pipe(
      Effect.mapError(() => new LinearUnavailable({ message: failureMessage })),
    );
  });

/** Linear GraphQL client used for validating org keys, listing teams/projects, and reading issues. */
export class LinearApi extends Context.Service<
  LinearApi,
  {
    readonly identity: (
      token: Redacted.Redacted,
    ) => Effect.Effect<LinearWorkspaceIdentity, LinearRejected | LinearUnavailable>;
    readonly teams: (
      token: Redacted.Redacted,
    ) => Effect.Effect<ReadonlyArray<LinearTeam>, LinearRejected | LinearUnavailable>;
    readonly teamProjects: (
      token: Redacted.Redacted,
      teamId: string,
    ) => Effect.Effect<ReadonlyArray<LinearProject>, LinearRejected | LinearUnavailable>;
    readonly initiatives: (
      token: Redacted.Redacted,
    ) => Effect.Effect<ReadonlyArray<LinearInitiative>>;
    readonly issues: (
      token: Redacted.Redacted,
      input: {
        readonly teamId: string;
        readonly linearProjectId: string | null;
        readonly includeCompleted: boolean;
      },
    ) => Effect.Effect<ReadonlyArray<LinearIssue>, LinearRejected | LinearUnavailable>;
  }
>()("@mend/api-server/services/LinearApi") {
  static readonly layer: Layer.Layer<LinearApi> = Layer.succeed(LinearApi, {
    identity: (token) =>
      graphql(
        token,
        ORG_QUERY,
        {},
        OrgIdentityData,
        "Linear did not answer when checking the API key. Try again shortly.",
      ).pipe(Effect.map((data) => data.organization)),
    teams: (token) =>
      graphql(
        token,
        TEAMS_QUERY,
        {},
        TeamsData,
        "Linear could not list teams. Check your connection and API key.",
      ).pipe(
        Effect.map((data) => data.teams.nodes.toSorted((a, b) => a.name.localeCompare(b.name))),
      ),
    teamProjects: (token, teamId) =>
      graphql(
        token,
        TEAM_PROJECTS_QUERY,
        { teamId },
        TeamProjectsData,
        "Linear could not list projects for this team.",
      ).pipe(
        Effect.map((data) =>
          (data.team?.projects.nodes ?? []).toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      ),
    initiatives: (token) =>
      graphql(
        token,
        INITIATIVES_QUERY,
        {},
        InitiativesData,
        "Linear could not list initiatives.",
      ).pipe(
        Effect.map((data) =>
          data.initiatives.nodes
            .map(
              (node): LinearInitiative => ({
                id: node.id,
                name: node.name,
                status: node.status ?? null,
                description: node.description ?? null,
              }),
            )
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
        // Initiatives are optional (not enabled on every Linear plan); degrade gracefully.
        Effect.orElseSucceed(() => []),
      ),
    issues: (token, { teamId, linearProjectId, includeCompleted }) => {
      const filter: Record<string, unknown> = {
        team: { id: { eq: teamId } },
        ...(linearProjectId === null ? {} : { project: { id: { eq: linearProjectId } } }),
        ...(includeCompleted ? {} : { state: { type: { nin: ["completed", "canceled"] } } }),
      };
      return graphql(
        token,
        TEAM_ISSUES_QUERY,
        { filter },
        IssuesData,
        "Linear could not load issues for this project.",
      ).pipe(
        Effect.map((data) =>
          data.issues.nodes.map(
            (node): LinearIssue => ({
              id: node.id,
              identifier: node.identifier,
              title: node.title,
              description: node.description,
              url: node.url,
              stateName: node.state?.name ?? null,
              stateType: node.state?.type ?? null,
              priority: node.priority,
              priorityLabel: node.priorityLabel,
              assigneeName: node.assignee?.name ?? null,
              labels: node.labels.nodes.map((label) => label.name),
              updatedAt: node.updatedAt,
            }),
          ),
        ),
      );
    },
  });
}
