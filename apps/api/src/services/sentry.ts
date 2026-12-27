import { SentryRejected, SentryUnavailable } from "@mend/api-contracts";
import type { SentryProject } from "@mend/domain/workbench";
import { Effect, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";

export interface SentryCredentials {
  readonly url: string;
  readonly organizationSlug: string;
  readonly token: Redacted.Redacted;
}

export interface SentryOrganization {
  readonly slug: string;
  readonly name: string;
  /** What the token may do in the organization, as Sentry reports it. */
  readonly scopes: ReadonlyArray<string>;
}

const OrganizationPayload = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  access: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** Sentry's API root says who is asking, and with which scopes. */
const RootPayload = Schema.Struct({
  auth: Schema.NullOr(
    Schema.Struct({ scopes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))) }),
  ),
});

const ProjectsPayload = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    slug: Schema.String,
    name: Schema.String,
    platform: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

const EnvironmentsPayload = Schema.Array(Schema.Struct({ name: Schema.String }));

/** Sentry answers at most 100 a page; ten pages are more projects than a picker can offer. */
const PAGE_SIZE = 100;
const PAGES_MAX = 10;

/** The next page's cursor in Sentry's `Link` header, or null on the last page. */
export const nextSentryCursor = (link: string | null): string | null => {
  for (const part of link?.split(",") ?? []) {
    if (!part.includes('rel="next"') || !part.includes('results="true"')) continue;
    return /cursor="([^"]+)"/.exec(part)?.[1] ?? null;
  }
  return null;
};

interface SentryAnswer<A> {
  readonly body: A;
  readonly nextCursor: string | null;
}

const sentryGet = <A>(
  creds: SentryCredentials,
  path: string,
  schema: Schema.Decoder<A>,
  failureMessage: string,
): Effect.Effect<SentryAnswer<A>, SentryRejected | SentryUnavailable> =>
  Effect.gen(function* () {
    const { status, body, link } = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${creds.url}${path}`, {
          headers: {
            authorization: `Bearer ${Redacted.value(creds.token)}`,
            accept: "application/json",
          },
          // The address was checked; one it redirects to was not.
          redirect: "error",
          signal: AbortSignal.timeout(12_000),
        });
        const parsed: unknown = await response.json().catch(() => null);
        return { status: response.status, body: parsed, link: response.headers.get("link") };
      },
      // Never keep the request, its token, or the raw fetch error.
      catch: () => new SentryUnavailable({ message: failureMessage }),
    });
    if (status === 401) {
      return yield* new SentryRejected({
        message: "Sentry refused this token. Check that it was copied whole and is still active.",
      });
    }
    if (status === 403) {
      return yield* new SentryRejected({
        message: `This token can't read the ${creds.organizationSlug} organization. It needs org:read, project:read and event:read.`,
      });
    }
    if (status === 404) {
      return yield* new SentryRejected({
        message: `Sentry has no organization called ${creds.organizationSlug} that this token can open.`,
      });
    }
    if (status < 200 || status >= 300) {
      return yield* new SentryUnavailable({ message: failureMessage });
    }
    const decoded = yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(() => new SentryUnavailable({ message: failureMessage })),
    );
    return { body: decoded, nextCursor: nextSentryCursor(link) };
  });

/** Sentry's REST API: checking a connection, and listing what a project can map to. */
export class SentryApi extends Context.Service<
  SentryApi,
  {
    readonly organization: (
      creds: SentryCredentials,
    ) => Effect.Effect<SentryOrganization, SentryRejected | SentryUnavailable>;
    readonly projects: (
      creds: SentryCredentials,
    ) => Effect.Effect<
      { readonly projects: ReadonlyArray<SentryProject>; readonly truncated: boolean },
      SentryRejected | SentryUnavailable
    >;
    readonly environments: (
      creds: SentryCredentials,
    ) => Effect.Effect<ReadonlyArray<string>, SentryRejected | SentryUnavailable>;
  }
>()("@mend/api-server/services/SentryApi") {
  static readonly layer: Layer.Layer<SentryApi> = Layer.succeed(SentryApi, {
    organization: (creds) =>
      Effect.gen(function* () {
        const unanswered =
          "Sentry didn't answer when Mend checked this token. Check the address and try again.";
        const { body } = yield* sentryGet(
          creds,
          `/api/0/organizations/${encodeURIComponent(creds.organizationSlug)}/`,
          OrganizationPayload,
          unanswered,
        );
        const scopes =
          body.access ??
          (yield* sentryGet(creds, "/api/0/", RootPayload, unanswered)).body.auth?.scopes ??
          [];
        return { slug: body.slug, name: body.name, scopes };
      }),
    projects: (creds) =>
      Effect.gen(function* () {
        const found: Array<SentryProject> = [];
        let cursor: string | null = null;
        let page = 0;
        do {
          const answer: SentryAnswer<typeof ProjectsPayload.Type> = yield* sentryGet(
            creds,
            `/api/0/organizations/${encodeURIComponent(creds.organizationSlug)}/projects/?per_page=${PAGE_SIZE}` +
              (cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`),
            ProjectsPayload,
            "Sentry didn't list its projects.",
          );
          for (const { id, slug, name, platform } of answer.body) {
            found.push({ id, slug, name, platform: platform ?? null });
          }
          cursor = answer.nextCursor;
          page += 1;
        } while (cursor !== null && page < PAGES_MAX);
        return {
          projects: found.toSorted((a, b) => a.slug.localeCompare(b.slug)),
          truncated: cursor !== null,
        };
      }),
    environments: (creds) =>
      sentryGet(
        creds,
        `/api/0/organizations/${encodeURIComponent(creds.organizationSlug)}/environments/`,
        EnvironmentsPayload,
        "Sentry didn't list its environments.",
      ).pipe(
        Effect.map(({ body }) =>
          // Events sent without an environment come back under an empty name.
          [...new Set(body.map(({ name }) => name).filter((name) => name !== ""))].toSorted(
            (a, b) => a.localeCompare(b),
          ),
        ),
      ),
  });
}
