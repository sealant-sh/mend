import {
  ConversationTurnsRepo,
  ConversationRequestsRepo,
  AuditEventsRepo,
  SessionControlEventsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SlackDefaultsRepo,
  SlackEventClaimsRepo,
  SlackInstallsRepo,
  SlackLinksRepo,
  SlackThreadsRepo,
  WorktreesRepo,
  ProjectRepositories,
} from "@mend/db";
import { ThreadProjectReader } from "@mend/inference";
import { SlackReports } from "@mend/jobs";
import { makeWindowLimiter } from "@mend/network";
import { SealantClients } from "@mend/sealant";
import { ResourceStatusReads, ConversationActions, LaunchActions } from "@mend/sessions";
import { SlackApi } from "@mend/slack/client";
import { SecretCipher, StoreReads } from "@mend/store";
import { Clock, FiberSet } from "effect";

import { ProjectAccess } from "./access.ts";
import { OwnerLanding } from "./owner-landing.ts";
import { SessionStart } from "./session-start.ts";
import { SessionSteering } from "./session-steering.ts";
import { type SlackRunnerOptions } from "./slack-runner-words.ts";

/** What every step of the Slack runner reads: its repos and services, Slack, its clock, its ceilings and its fibers. */
export interface SlackRunnerContext {
  readonly resourceStatus: ResourceStatusReads["Service"];
  readonly installs: SlackInstallsRepo["Service"];
  readonly links: SlackLinksRepo["Service"];
  readonly defaults: SlackDefaultsRepo["Service"];
  readonly threads: SlackThreadsRepo["Service"];
  readonly claims: SlackEventClaimsRepo["Service"];
  readonly sessions: SessionsRepo["Service"];
  readonly worktrees: WorktreesRepo["Service"];
  readonly audit: AuditEventsRepo["Service"];
  readonly cipher: SecretCipher["Service"];
  readonly slack: SlackApi["Service"];
  readonly access: ProjectAccess["Service"];
  readonly projectRepositories: ProjectRepositories["Service"];
  readonly start: SessionStart["Service"];
  readonly sealant: SealantClients["Service"];
  readonly reader: ThreadProjectReader["Service"];
  readonly storeReads: StoreReads["Service"];
  readonly conversationActions: ConversationActions["Service"];
  readonly launchActions: LaunchActions["Service"];
  readonly engineConversationActions: ConversationActions["Service"];
  readonly steering: SessionSteering["Service"];
  readonly conversationTurns: ConversationTurnsRepo["Service"];
  readonly conversationRequests: ConversationRequestsRepo["Service"];
  readonly controls: SessionControlEventsRepo["Service"];
  readonly processes: SessionProcessesRepo["Service"];
  readonly ownerLanding: OwnerLanding["Service"];
  readonly reports: SlackReports["Service"];
  readonly clock: Clock.Clock;
  readonly now: () => number;
  readonly ceiling: ReturnType<typeof makeWindowLimiter>;
  readonly inferenceCeiling: ReturnType<typeof makeWindowLimiter>;
  readonly work: FiberSet.FiberSet<void>;
  readonly options: SlackRunnerOptions;
}
