import type { PgClient } from "@effect/sql-pg";
import { Layer } from "effect";

import type { MendDB } from "../../client.ts";
import { OrganizationInvitationsRepo } from "./organization-invitations.ts";
import { OrganizationMembersRepo } from "./organization-members.ts";
import { OrganizationsRepo } from "./organizations.ts";

export * from "./organizations.ts";
export * from "./organization-members.ts";
export * from "./organization-invitations.ts";

/** Every organization repository over one database: organizations, their members and their invitations. */
export const OrganizationReposLayer: Layer.Layer<
  OrganizationsRepo | OrganizationMembersRepo | OrganizationInvitationsRepo,
  never,
  MendDB | PgClient.PgClient
> = Layer.mergeAll(
  OrganizationsRepo.layer,
  OrganizationMembersRepo.layer,
  OrganizationInvitationsRepo.layer,
);
