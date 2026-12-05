import { WorkspaceImage } from "@mend/domain";
import { Project, redactNullableUrlCredentials } from "@mend/domain/workbench";
import { Schema } from "effect";

import { projects } from "../../schema/workbench.ts";

export const decodeWorkspaceImage = Schema.decodeUnknownSync(WorkspaceImage);

// Every project read reaches everyone who can see the project: a credential in the URL never
// leaves here, whatever an older server stored.
export const toProject = ({
  removalPhase: _phase,
  removalId: _id,
  removalSince: _since,
  removedAt: _removedAt,
  removedByUserId: _removedBy,
  removalLegacy: _legacy,
  ...row
}: typeof projects.$inferSelect): Project =>
  new Project({
    ...row,
    originUrl: redactNullableUrlCredentials(row.originUrl),
    workspaceImage: decodeWorkspaceImage(row.workspaceImage),
  });
