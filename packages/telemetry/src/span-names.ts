/**
 * The name and words each of Mend's spans reads by in Sentry (SLNT-1407). The code names a span
 * for the function it times (`Effect.fn("SessionEngine.provision")`); a person reading a trace
 * wants the operation (`mend.session.provision`, "record new session"). The exporter renames each
 * span by this table (`enrich.ts`) and keeps the code's name in `code.function.name`.
 *
 * - A name is `mend.<area>.<operation>`, lower snake case: `area` one of `AREAS`, Mend's own nouns,
 *   and `operation` what happens, a verb or a verb and its object. Never a function's shape
 *   (`_as`, `_for`, `_of`, `_once`, `_if_needed`) or a class's name.
 * - A description is two to five lower-case words that say what happened, and no other name has it.
 * - Two spans share a name only when they do the same thing (each agent adapter's `send_turn`).
 *
 * Every span the source names is here: `span-names.test.ts` and the `mend/span-name` lint rule
 * hold the source and this table to each other and to the convention. Dependency-free: the lint
 * rule loads it.
 */

/** The areas of `mend.<area>.<operation>`: the product's nouns, never a class's. */
export const AREAS: ReadonlySet<string> = new Set([
  "access",
  "agent",
  "auth",
  "blob",
  "capture",
  "change",
  "checkpoint",
  "db",
  "dotfiles",
  "feature_map",
  "folder",
  "gateway",
  "github",
  "handoff",
  "harness",
  "home",
  "inference",
  "job",
  "landing",
  "mcp",
  "member",
  "memory",
  "mode",
  "notification",
  "page",
  "preview",
  "process",
  "project",
  "pull_request",
  "resource",
  "review",
  "run",
  "screen",
  "sealant",
  "service",
  "session",
  "shell",
  "signer",
  "slack",
  "store",
  "turn",
  "web",
  "workspace",
  "worktree",
]);

/** By the name the code gives a span: the name and description Sentry shows. */
export const SPAN_NAMES: Readonly<Record<string, readonly [name: string, description: string]>> = {
  // A session's own work after its launch, each a trace of its own linked to it (SLNT-1404)
  "mend.session.record_first_output": ["mend.session.record_first_output", "record first output"],
  "mend.session.settle_run": ["mend.session.settle_run", "settle finished run"],
  "mend.session.record_process_end": ["mend.session.record_process_end", "record process end"],
  "mend.session.recheck_drain": ["mend.session.recheck_drain", "recheck stalled drain"],
  "mend.session.read_capture_status": ["mend.session.read_capture_status", "read capture status"],
  "mend.session.read_runtime_deadline": [
    "mend.session.read_runtime_deadline",
    "read runtime deadline",
  ],
  "mend.session.flush_deferred": ["mend.session.flush_deferred", "flush deferred work"],
  "mend.session.warm_harness": ["mend.session.warm_harness", "warm up agent harness"],
  "mend.session.follow_run": ["mend.session.follow_run", "start following session run"],
  "mend.session.reconcile_logins": ["mend.session.reconcile_logins", "reconcile logins at boot"],
  "mend.screen.start": ["mend.screen.start", "start session screen"],
  "mend.screen.boot": ["mend.screen.boot", "boot screen after restart"],
  "mend.screen.open_hand": ["mend.screen.open_hand", "open screen control hand"],
  "mend.screen.start_over": ["mend.screen.start_over", "start screen over at boot"],
  "mend.workspace.check_leftover": ["mend.workspace.check_leftover", "check leftover workspace"],
  "mend.workspace.dial_forward": ["mend.workspace.dial_forward", "dial workspace port forward"],
  "mend.session.open_output": ["mend.session.open_output", "open agent output"],
  // A page's live updates, after the request that opened them (SLNT-1404)
  "mend.page.open_updates": ["mend.page.open_updates", "open page updates"],
  "mend.session.open_conversation_stream": [
    "mend.session.open_conversation_stream",
    "open conversation stream",
  ],
  "mend.process.open_log_stream": ["mend.process.open_log_stream", "open process log stream"],
  "mend.page.refresh_view": ["mend.page.refresh_view", "refresh page view"],
  // The T3 gateway's own work, each a trace of its own (SLNT-1404)
  "mend.gateway.read_native_history": ["mend.gateway.read_native_history", "read native history"],
  "mend.gateway.refresh_pull_requests": [
    "mend.gateway.refresh_pull_requests",
    "refresh linked pull requests",
  ],
  "mend.gateway.restore_queue": ["mend.gateway.restore_queue", "restore queued messages"],
  "mend.gateway.check_device": ["mend.gateway.check_device", "check paired device"],
  // mend acp, the CLI's ACP agent: a tool's thread driving a Mend session
  "AcpWire.request": ["mend.session.ask_acp_client", "ask the acp client"],
  "Bridges.create": ["mend.session.open_acp_session", "open acp session"],
  "Bridges.open": ["mend.session.attach_acp_session", "attach acp session"],
  "Bridges.list": ["mend.session.list_acp_sessions", "list acp sessions"],
  "Registry.put": ["mend.session.record_acp_session", "record acp session"],
  "Registry.get": ["mend.session.read_acp_session", "read acp session record"],
  "Registry.list": ["mend.session.list_acp_records", "list acp session records"],
  "AcpStatus.read": ["mend.session.read_acp_status", "read acp session status"],
  "StatusSource.inboxRow": ["mend.session.read_inbox_row", "read session inbox row"],
  "StatusSource.changeStats": ["mend.change.read_stats", "read change stats"],
  "StatusSource.comments": ["mend.change.read_comments", "read change comments"],
  "StatusSource.previews": ["mend.worktree.read_previews", "read worktree previews"],
  "Registry.remove": ["mend.session.remove_acp_record", "remove acp session record"],
  "PendingHandoffs.pendingOf": ["mend.handoff.find_unanswered", "find unanswered acp handoff"],
  "PendingHandoffs.begin": ["mend.handoff.record_unanswered", "record acp handoff before upload"],
  "PendingHandoffs.bundleOf": ["mend.handoff.read_kept_bundle", "read kept acp handoff bundle"],
  "PendingHandoffs.adopt": ["mend.handoff.carry_on_unfinished", "carry acp handoff on"],
  "PendingHandoffs.answered": ["mend.handoff.record_answer", "record acp handoff answer"],
  "PendingHandoffs.settle": ["mend.handoff.clear_answered", "clear answered acp handoff"],
  "PendingHandoffs.sweep": ["mend.handoff.sweep_unanswered", "sweep unanswered acp handoffs"],
  "FolderHandoff.projectOf": ["mend.folder.match_project", "match folder to project"],
  "FolderHandoff.handOff": ["mend.handoff.send_folder", "hand off tool folder"],
  "MendApi.reloadLogin": ["mend.auth.reload_cli_login", "reload cli login"],
  "SessionBridge.prompt": ["mend.turn.run_acp_prompt", "run acp prompt"],
  "SessionBridge.setConfig": ["mend.session.set_acp_option", "set acp session option"],
  "SessionBridge.attach": ["mend.session.follow_acp_session", "follow acp session"],
  // auth
  "Auth.accessKeySession": ["mend.auth.authenticate_access_key", "authenticate access key"],
  "Auth.getSession": ["mend.auth.authenticate_request", "authenticate request"],
  // access
  "ProjectAccess.change": ["mend.access.authorize_change", "authorize change"],
  "ProjectAccess.requireOperator": ["mend.access.authorize_operator", "authorize operator"],
  "ProjectAccess.requireOwner": ["mend.access.authorize_owner", "authorize organization owner"],
  "ProjectAccess.sessionAsMember": [
    "mend.access.authorize_page_viewer",
    "authorize session page viewer",
  ],
  "ProjectAccess.projectAs": ["mend.access.authorize_project", "authorize project"],
  "ProjectAccess.manageProject": [
    "mend.access.authorize_project_management",
    "authorize project management",
  ],
  "ProjectAccess.sessionAs": ["mend.access.authorize_session", "authorize session"],
  "ProjectAccess.sessionView": ["mend.access.authorize_session_view", "authorize session view"],
  "ProjectAccess.worktree": ["mend.access.authorize_worktree", "authorize worktree"],
  "ProjectAccess.visibleProjectsOf": ["mend.access.list_visible_projects", "list visible projects"],
  "SessionEngine.reconcileAccess": [
    "mend.access.stop_revoked_sessions",
    "stop sessions that lost access",
  ],
  // session
  "SessionEngine.addRepository": ["mend.session.add_repository", "add repository to session"],
  "SessionEngine.addLinkedRepositories": [
    "mend.session.add_linked_repositories",
    "add linked projects at launch",
  ],
  "SessionEngine.attachRun": ["mend.session.attach_run", "attach sealant run to session"],
  "SessionEngine.backfillNativeHistory": [
    "mend.session.backfill_history",
    "backfill native agent history",
  ],
  "SessionEngine.carryCodexConversations": [
    "mend.session.carry_codex_conversations",
    "carry over codex conversations",
  ],
  "SessionEngine.classifyUnclassifiedSessions": [
    "mend.session.classify_transcripts",
    "classify restart transcripts",
  ],
  "SessionStart.createAs": ["mend.session.create", "create session"],
  "SessionStart.createInWorktreeAs": ["mend.session.join_worktree", "create session in worktree"],
  "mend.session.launch": ["mend.session.launch", "launch session"],
  "SessionEngine.launchProtocol": ["mend.session.launch_conversation", "launch conversation agent"],
  "SessionEngine.launchFollowUp": [
    "mend.session.launch_follow_up",
    "launch session with follow-up",
  ],
  "RetainedExecutorPreparations.prepare": [
    "mend.session.prepare_retained_executor",
    "ready retained executor for process",
  ],
  "RetainedAgentStarts.start": ["mend.agent.start_retained", "start agent in kept executor"],
  "FreshLaunchAdmissions.admit": ["mend.session.admit_launch", "admit fresh launch"],
  "ComputePlacement.resolveForLaunch": [
    "mend.session.resolve_compute_placement",
    "resolve session compute placement",
  ],
  "FreshExecutorClaims.claim": ["mend.session.claim_launch_executor", "claim executor for launch"],
  "ClaimedStandbyStarts.startClaimedStandby": [
    "mend.session.start_claimed_standby",
    "start claimed standby executor",
  ],
  "HarnessStateRestores.restoreHarnessState": [
    "mend.harness.restore_saved_state",
    "restore saved harness state",
  ],
  "FreshWorkspaceSetups.setUpWorkspace": [
    "mend.session.set_up_workspace",
    "set up launch workspace",
  ],
  "FreshAgentStarts.startAgent": ["mend.agent.start_fresh", "start agent in new executor"],
  "SessionEngine.launchInRetainedWorkspace": [
    "mend.session.launch_retained",
    "launch in retained workspace",
  ],
  "SessionNamer.name": ["mend.session.name", "name session from prompt"],
  "SessionEngine.prepareNativeFork": [
    "mend.session.prepare_native_fork",
    "prepare native conversation fork",
  ],
  "SessionEngine.provision": ["mend.session.provision", "record new session"],
  "SessionEngine.reconcileSession": ["mend.session.reconcile", "reconcile session status"],
  "SessionEngine.rehydrateProtocolProcess": [
    "mend.session.recover_conversation",
    "recover conversation after restart",
  ],
  "SessionEngine.relaunchProtocolProcess": [
    "mend.session.relaunch_conversation",
    "relaunch unrecoverable conversation agent",
  ],
  "SessionEngine.relinkRepositories": [
    "mend.session.relink_repositories",
    "relink restored session repositories",
  ],
  "SessionEngine.removeWhenStopped": ["mend.session.remove", "remove stopped session"],
  "SessionEngine.startInConversation": [
    "mend.session.restart_shared_conversation",
    "restart shared conversation as sender",
  ],
  "SessionEngine.resumeSession": ["mend.session.resume", "resume session"],
  "SessionEngine.resume": ["mend.session.resume_all", "resume sessions at boot"],
  "mend.session.start": ["mend.session.start", "create and launch session"],
  "FeatureWorkflows.tick": ["mend.session.workflow_step", "advance a feature workflow"],
  "QueuedSessions.startClaimed": ["mend.session.start_queued", "start queued session"],
  "SessionEngine.stop": ["mend.session.stop", "stop session"],
  "SessionEngine.stopSession": ["mend.session.stop_and_release", "stop session and workspace"],
  "ProtocolIdleStop.stopIfIdle": ["mend.session.stop_idle_conversation", "stop idle conversation"],
  "TerminalIdleStop.stopIfIdle": ["mend.session.stop_idle_terminal", "stop idle terminal"],
  "ProtocolIdleStop.sweep": [
    "mend.session.sweep_idle_conversations",
    "sweep idle conversation sessions",
  ],
  "TerminalIdleStop.sweep": ["mend.session.sweep_idle_terminals", "sweep idle terminal sessions"],
  // mode
  "SessionEngine.switchModeEnding": ["mend.mode.hand_over_agent", "hand agent to new mode"],
  "SessionEngine.switchMode": ["mend.mode.switch", "switch session mode"],
  "SessionEngine.switchConversationToTerminal": [
    "mend.mode.switch_to_terminal",
    "switch conversation to terminal",
  ],
  // turn
  "SessionEngine.steerTurn": ["mend.turn.accept_steer", "check and send steer"],
  "SessionEngine.submitTurnChecked": ["mend.turn.accept_message", "check sender and submit turn"],
  "mend.turn.complete": ["mend.turn.complete", "complete turn"],
  "ProtocolHost.deliverSteer": ["mend.turn.deliver_steer", "deliver steer to turn"],
  "mend.turn.dispatch": ["mend.turn.dispatch", "dispatch turn"],
  "mend.turn.first_output": ["mend.turn.first_output", "receive first agent output"],
  "mend.turn.input": ["mend.turn.input", "send turn input"],
  "ProtocolTurns.interruptTurn": ["mend.turn.interrupt", "interrupt turn"],
  "SessionEngine.sendTerminalMessage": [
    "mend.turn.queue_terminal_message",
    "queue message for terminal agent",
  ],
  "SessionEngine.respondRequest": ["mend.turn.respond", "answer agent request"],
  "mend.turn.run": ["mend.turn.run", "run turn"],
  "ProtocolTurns.sendMessage": ["mend.turn.send_message", "send conversation message"],
  "ProtocolHost.sendSteer": ["mend.turn.send_steer", "send steer and await turn"],
  "ProtocolHost.steerTurn": ["mend.turn.steer", "steer running turn"],
  "ProtocolTurns.submitTurn": ["mend.turn.submit", "submit turn"],
  "SessionEngine.deliverTerminalTurns": [
    "mend.turn.type_into_terminal",
    "type queued message into terminal",
  ],
  // agent
  "AntigravityAdapter.respond": ["mend.agent.answer_approval", "answer agent approval request"],
  "ClaudeAdapter.respond": ["mend.agent.answer_approval", "answer agent approval request"],
  "CodexAdapter.respond": ["mend.agent.answer_approval", "answer agent approval request"],
  "AntigravityAdapter.respondInput": ["mend.agent.answer_question", "answer agent input request"],
  "ClaudeAdapter.respondInput": ["mend.agent.answer_question", "answer agent input request"],
  "CodexAdapter.respondInput": ["mend.agent.answer_question", "answer agent input request"],
  "ClaudeAdapter.selectionControl": ["mend.agent.apply_selection", "apply turn selection to agent"],
  "ProtocolHost.attach": ["mend.agent.attach", "attach agent adapter"],
  "AntigravityAdapter.call": ["mend.agent.call", "call agent protocol method"],
  "CodexAdapter.call": ["mend.agent.call", "call agent protocol method"],
  "CodexAdapter.quiescence": ["mend.agent.check_quiescence", "check agent background work"],
  "AntigravityAdapter.close": ["mend.agent.close", "close agent protocol connection"],
  "ClaudeAdapter.close": ["mend.agent.close", "close agent protocol connection"],
  "CodexAdapter.close": ["mend.agent.close", "close agent protocol connection"],
  "SessionEngine.commitConversationState": [
    "mend.agent.commit_opencode_state",
    "commit opencode conversation state",
  ],
  "ClaudeAdapter.endWork": ["mend.agent.end_background_work", "end agent background work"],
  "CodexAdapter.endWork": ["mend.agent.end_background_work", "end agent background work"],
  "AntigravityAdapter.interrupt": ["mend.agent.interrupt_turn", "ask agent to interrupt"],
  "ClaudeAdapter.interrupt": ["mend.agent.interrupt_turn", "ask agent to interrupt"],
  "CodexAdapter.interrupt": ["mend.agent.interrupt_turn", "ask agent to interrupt"],
  "SessionEngine.observeExternalAgents": [
    "mend.agent.observe_external",
    "observe external agent processes",
  ],
  "ProtocolHost.rehydrate": ["mend.agent.rehydrate", "rehydrate agent adapter from replay"],
  "SessionEngine.deliverNativeBootstrap": [
    "mend.agent.seed_native_history",
    "seed native conversation history",
  ],
  "ProtocolTurns.askPerson": ["mend.agent.ask_person", "open question for person"],
  "ProtocolTurns.respondRequest": ["mend.agent.send_response", "send request answer to agent"],
  "AntigravityAdapter.sendTurn": ["mend.agent.send_turn", "deliver turn prompt to agent"],
  "ClaudeAdapter.sendTurn": ["mend.agent.send_turn", "deliver turn prompt to agent"],
  "CodexAdapter.sendTurn": ["mend.agent.send_turn", "deliver turn prompt to agent"],
  "SessionEngine.opencodeLaunchSnapshot": [
    "mend.agent.snapshot_opencode_conversations",
    "read opencode conversations before launch",
  ],
  "AntigravityAdapter.steer": ["mend.agent.steer_turn", "send steer to agent"],
  "ClaudeAdapter.steer": ["mend.agent.steer_turn", "send steer to agent"],
  "CodexAdapter.steer": ["mend.agent.steer_turn", "send steer to agent"],
  // harness
  "SessionEngine.harvestHarnessState": ["mend.harness.harvest_state", "save native harness state"],
  "SessionEngine.relocateHarnessHome": [
    "mend.harness.relocate_home",
    "relocate harness home directories",
  ],
  // process
  "SessionEngine.endAgentProcess": ["mend.process.record_agent_end", "record agent process end"],
  // workspace
  "SessionEngine.awaitBootstrap": [
    "mend.workspace.await_bootstrap",
    "wait for install.sh bootstrap",
  ],
  "SessionEngine.adoptClaimedWorkspace": [
    "mend.workspace.adopt_standby",
    "adopt claimed standby workspace",
  ],
  "SessionEngine.executorLostOnEnd": ["mend.workspace.check_lost", "check workspace loss at end"],
  "SessionEngine.runDrain": ["mend.workspace.drain", "drain and save workspace"],
  "SessionEngine.changingBoatKey.drain": [
    "mend.workspace.drain_boat_standbys",
    "drain standbys for key change",
  ],
  "SessionEngine.installDependenciesIfNeeded": [
    "mend.workspace.install_dependencies",
    "install workspace dependencies",
  ],
  "SessionEngine.prepareExecutor": ["mend.workspace.prepare", "prepare new workspace"],
  "SessionEngine.provisionWorkspace": ["mend.workspace.provision", "provision workspace"],
  "SessionEngine.provisionHotWorkspace": [
    "mend.workspace.provision_standby",
    "provision standby workspace",
  ],
  "SessionEngine.readWorkspaceMendToml": [
    "mend.workspace.read_mend_toml",
    "read mend.toml in workspace",
  ],
  "SessionEngine.captureReaper": ["mend.workspace.reap_leases", "reap leases and stalled drains"],
  "SessionEngine.sweepLeftovers": [
    "mend.workspace.reap_leftovers",
    "reap leftover settled workspaces",
  ],
  "SessionEngine.rebindExecutorScopes": [
    "mend.workspace.rebind_sockets",
    "rebind workspace socket scopes",
  ],
  "SessionEngine.reconcileHotPoolOnce": [
    "mend.workspace.reconcile_standby_pool",
    "reconcile project standby pool",
  ],
  "SessionEngine.recordKept": ["mend.workspace.record_kept", "record workspace kept unsaved"],
  "SessionEngine.recoverRetiring": [
    "mend.workspace.recover_retirement",
    "recover stalled workspace retirement",
  ],
  "SessionEngine.retainedWorkspaceSweep": [
    "mend.workspace.renew_ttl",
    "renew leased workspace ttls",
  ],
  "SessionEngine.replaceWorkspaceNow": [
    "mend.workspace.replace_on_request",
    "replace workspace for owner",
  ],
  "SessionEngine.replaceRetiring": [
    "mend.workspace.replace_retiring",
    "replace retiring workspace",
  ],
  "SessionMoves.move": ["mend.session.move", "move session between placements"],
  "SessionTakeover.takeover": ["mend.session.takeover", "take over offline paired-node session"],
  "FencedPreservations.deliverPending": [
    "mend.session.deliver_fence_notice",
    "deliver node fence notice",
  ],
  "FencedPreservations.sweepPending": [
    "mend.session.sweep_fence_notices",
    "sweep pending fence notices",
  ],
  "FencedPreservations.exportAsBranch": [
    "mend.session.export_fenced_preservation",
    "export fenced preservation as branch",
  ],
  "FencedPreservations.discard": [
    "mend.session.discard_fenced_preservation",
    "discard fenced preservation",
  ],
  "HarnessLayoutSteps.resetSshUser": ["mend.workspace.reset_ssh_user", "reset workspace ssh user"],
  "SessionEngine.sweepRetirements": [
    "mend.workspace.sweep_retirements",
    "check workspaces marked to retire",
  ],
  "SessionEngine.hotPoolSweep": [
    "mend.workspace.sweep_standby_pool",
    "sweep standby workspace pool",
  ],
  "SessionEngine.terminateWorkspace": ["mend.workspace.terminate", "terminate workspace"],
  "SessionEngine.wakeWorkspace": ["mend.workspace.wake", "wake workspace"],
  "SessionEngine.writeWorkspaceFiles": ["mend.workspace.write_files", "write files into workspace"],
  "SessionEngine.applyGitAuthor": ["mend.workspace.write_git_author", "write git author config"],
  "SessionEngine.appendWorkspaceNote": ["mend.workspace.write_note", "write workspace note"],
  "SessionEngine.placeKeptPastedImages": [
    "mend.workspace.place_kept_images",
    "place kept pasted images",
  ],
  // home
  "DotfilesCloner.archive": ["mend.home.archive_dotfiles", "clone and pack dotfiles"],
  "SessionEngine.deliverToPerson": ["mend.home.deliver", "deliver person home files"],
  "SessionEngine.deliverSecretFiles": ["mend.home.deliver_secret_files", "deliver secret files"],
  "SessionEngine.deliverSkillsToWorkspace": [
    "mend.home.deliver_skills",
    "deliver skills into home",
  ],
  "HarnessLayoutSteps.processAs": ["mend.home.prepare", "prepare person home for process"],
  "HarnessLayoutSteps.reconcileLogins": [
    "mend.home.reconcile_logins",
    "reconcile executor home logins",
  ],
  "HarnessLayoutSteps.releaseIdle": ["mend.home.release_idle_logins", "release idle person logins"],
  "HarnessLayoutSteps.relogin": ["mend.home.rewrite_logins", "rewrite logins after auth failure"],
  "SessionEngine.evictReservedSecretFiles": [
    "mend.home.set_aside_secret_files",
    "set aside reserved secret files",
  ],
  "HarnessLayoutSteps.writeLogins": ["mend.home.write_logins", "write person logins"],
  "SessionEngine.applyDefaultShellProfile": [
    "mend.home.write_shell_profile",
    "write default shell profile",
  ],
  // memory
  "SessionEngine.deliverAgentMemory": ["mend.memory.deliver", "deliver owner agent memory"],
  "SessionEngine.deliverPersonMemory": [
    "mend.memory.deliver_person",
    "deliver person agent memory",
  ],
  "SessionEngine.handOverAgentMemory": ["mend.memory.hand_over", "hand over worktree home memory"],
  "SessionEngine.migratePreReleaseMemory": [
    "mend.memory.migrate_pre_release",
    "migrate pre-release agent memory",
  ],
  "SessionEngine.readBackAgentMemory": ["mend.memory.read_back", "read back agent memory"],
  // worktree
  "SessionEngine.createWorktreeIn": ["mend.worktree.create", "create worktree"],
  "SessionEngine.spreadWorktree": [
    "mend.worktree.add_repositories",
    "check out missing repositories",
  ],
  "StoreWorktrees.removeWorktree": ["mend.worktree.remove", "remove store worktree"],
  "StoreWorktrees.resetWorktree": ["mend.worktree.reset", "reset worktree to base"],
  "SessionEngine.takeWorktreeSnapshot": ["mend.worktree.snapshot", "snapshot worktree"],
  "ProjectLocalWorktrees.start": ["mend.worktree.start_local", "start project local worktree"],
  // checkpoint
  "SessionEngine.checkpointNow": ["mend.checkpoint.save", "save checkpoint on demand"],
  "SessionEngine.landingCheckpoint": ["mend.checkpoint.save_landing", "save landing checkpoint"],
  "SessionEngine.takeCheckpoint": ["mend.checkpoint.take", "take session checkpoint"],
  "StoreWorktrees.checkpoint": ["mend.checkpoint.write_commit", "write checkpoint commit"],
  // capture
  "CaptureRetention.run": ["mend.capture.apply_retention", "thin and retire captures"],
  "SessionCaptureApi.uploadComplete": [
    "mend.capture.complete_upload",
    "complete capture multipart upload",
  ],
  "SessionEngine.flushCaptures": ["mend.capture.flush", "flush worktree captures"],
  "SessionEngine.flushBeforeHarvest": [
    "mend.capture.await_final_flush",
    "await final capture ship",
  ],
  "CaptureSources.publish": ["mend.capture.publish_source", "publish capture source archive"],
  "SessionEngine.observeCaptureFlush": [
    "mend.capture.request_flush",
    "request workspace capture flush",
  ],
  "SessionCaptureApi.uploadUrls": ["mend.capture.sign_upload_urls", "sign capture upload urls"],
  "SessionCaptureChannel.route": ["mend.capture.serve_route", "serve capture route"],
  "SessionChannel.request": ["mend.session.serve_channel_request", "serve session channel request"],
  "SessionChannel.gitTransport": [
    "mend.session.plan_git_transport",
    "plan workspace git transport",
  ],
  // blob
  "BlobStore.remove": ["mend.blob.delete", "delete stored blob"],
  "BlobStore.createMultipart": ["mend.blob.start_upload", "start multipart blob upload"],
  // change
  "GitOpsRunner.bundle": ["mend.change.bundle", "bundle change for pull"],
  "Landing.bundle": ["mend.change.bundle", "bundle change for pull"],
  "StoreRemotes.bundle": ["mend.change.bundle", "bundle change for pull"],
  "StoreReads.diffWorktree": ["mend.change.diff_worktree", "diff worktree against base"],
  // review
  "ReviewPrep.observe": ["mend.review.check_settled", "check session settled for review"],
  "BriefCompiler.compile": ["mend.review.compile_brief", "compile change brief"],
  "TourComposer.compose": ["mend.review.compose_tour", "compose review tour"],
  "FollowUpDelivery.deliver": ["mend.review.deliver_follow_up", "deliver review follow-up"],
  "SummaryObserver.observe": ["mend.review.observe_summary", "recompute change summary"],
  "SessionChanges.openReviewResult": ["mend.review.open_slice", "open review slice"],
  "ReviewPrep.prepare": ["mend.review.prepare", "prepare change review"],
  "ReviewPrep.queuePasses": ["mend.review.queue_passes", "queue review passes"],
  "ChangeReader.read": ["mend.review.read_change", "draft review comments on change"],
  "ReadChange.read": ["mend.review.read_change_diff", "read diff for brief"],
  "ReadRecording.read": ["mend.review.read_recording", "read run recording for brief"],
  "ReplyOnBrief.reply": ["mend.review.reply_on_brief", "reply on brief thread"],
  "CommentRouter.route": ["mend.review.route_comment", "route reviewer comment"],
  "ChangeSuggester.suggest": ["mend.review.suggest_changes", "draft suggested changes"],
  "FailureSummarizer.summarize": ["mend.review.summarize_failure", "summarize failed run"],
  // landing
  "LandingPullRequests.adoptPullRequest": [
    "mend.landing.adopt_pull_request",
    "adopt existing pull request",
  ],
  "RequestIntentReader.read": ["mend.landing.classify_request", "classify request intent"],
  "GitOpsRunner.probeRemote": [
    "mend.landing.compare_remote_branch",
    "compare remote branch with change",
  ],
  "StoreRemotes.probeRemote": [
    "mend.landing.compare_remote_branch",
    "compare remote branch with change",
  ],
  "AutomaticLanding.consider": ["mend.landing.decide_turns", "decide automatic turn landings"],
  "OwnerLanding.landWorktree": ["mend.landing.land_worktree", "land each worktree repository"],
  "LandingPullRequests.linkSiblings": ["mend.landing.link_siblings", "link sibling pull requests"],
  "PullRequests.link": ["mend.landing.link_pull_request", "add siblings to pull request"],
  "Landing.land": ["mend.landing.land_change", "land change"],
  "WorkspaceLanding.land": ["mend.landing.land_from_workspace", "land change from workspace"],
  observeWorktree: ["mend.landing.observe_worktree", "observe landing of each repository"],
  observeLandings: ["mend.landing.observe_state", "observe change landing state"],
  "GitOpsRunner.push": ["mend.landing.push_branch", "push landing branch"],
  "StoreRemotes.push": ["mend.landing.push_branch", "push landing branch"],
  "LandingPullRequests.refreshPullRequest": [
    "mend.landing.refresh_pull_request",
    "refresh landed pull request",
  ],
  "AutomaticLanding.sweep": ["mend.landing.sweep_ended_turns", "sweep sessions for auto-landing"],
  "GitOpsRunner.landingCommit": ["mend.landing.write_commit", "write landing commit"],
  "StoreRemotes.landingCommit": ["mend.landing.write_commit", "write landing commit"],
  // pull_request
  "LandingDescriptions.afterTour": [
    "mend.pull_request.describe_tour",
    "write tour into description",
  ],
  "PullRequests.find": ["mend.pull_request.find", "find change's pull request"],
  "PullRequests.proofItems": [
    "mend.pull_request.list_proof_media",
    "list pull request proof media",
  ],
  "PullRequests.observe": ["mend.pull_request.observe", "read pull request state"],
  "PullRequests.publish": ["mend.pull_request.publish", "open or update pull request"],
  // preview
  "PreviewPreparation.consider": [
    "mend.preview.decide_preparations",
    "decide turn preview preparation",
  ],
  "PreviewIdentity.exchangeTicket": [
    "mend.preview.exchange_ticket",
    "exchange preview sign-in ticket",
  ],
  "SessionEngine.recordStop": ["mend.preview.record_stop", "record who stopped preview"],
  "SessionEngine.runPreviewStart": ["mend.preview.start", "start preview service"],
  "ProjectPreviews.start": ["mend.preview.start_project_preview", "start project preview"],
  // service
  "ServiceHost.start": ["mend.service.bind_host_port", "bind service host port"],
  "ServiceHost.startUdp": ["mend.service.bind_udp_port", "bind service udp port"],
  "ServiceHost.stop": ["mend.service.close_host_port", "close service host port"],
  "SessionEngine.runPlanSetup": ["mend.service.prepare_setup", "prepare service setup run"],
  "SessionEngine.runPlan": ["mend.service.run_plan", "run service start plan"],
  "SessionEngine.runServiceRecipe": ["mend.service.run_recipe", "run service recipe"],
  "SetupRunner.run": ["mend.service.run_setup", "run service setup steps"],
  "SessionEngine.openServiceAttempt": ["mend.service.start_attempt", "start service attempt"],
  "SessionEngine.stopService": ["mend.service.stop", "stop service"],
  "SessionEngine.stopServices": ["mend.service.stop_session_services", "stop all session services"],
  // shell
  "SessionEngine.openShell": ["mend.shell.open", "open shell"],
  "SessionEngine.stopShell": ["mend.shell.stop", "stop shell"],
  // resource
  "ResourceDefinitions.add": ["mend.resource.add", "add resource definition"],
  "ResourceTableWrites.appendResourceTable": [
    "mend.resource.append_table",
    "append resource table to mend.toml",
  ],
  "Resources.applyChoice": ["mend.resource.apply_choice", "apply worktree resource choice"],
  "ResourceDatabases.archive": ["mend.resource.archive_instance", "archive resource instance"],
  "ResourceRuntime.stoppedDependency": [
    "mend.resource.find_stopped_dependency",
    "find stopped service dependency",
  ],
  "ResourceDefinitions.list": ["mend.resource.list", "list project resources"],
  "ResourceStatusReads.forWorktree": [
    "mend.resource.read_worktree_status",
    "read worktree resource status",
  ],
  "ResourceRuntime.relink": ["mend.resource.relink_workspaces", "relink resources into workspaces"],
  "Resources.remove": ["mend.resource.remove", "remove resource definition"],
  "Resources.reset": ["mend.resource.reset", "reset resource on request"],
  "ResourceDatabases.reset": ["mend.resource.reset_database", "reset postgres database from dump"],
  "ResourceImageResolver.resolve": ["mend.resource.resolve_image", "pin resource image digest"],
  "Resources.start": ["mend.resource.start", "start resource instance"],
  "Resources.stop": ["mend.resource.stop", "stop resource instance"],
  "Resources.use": ["mend.resource.use", "set worktree resource use"],
  // screen
  "ScreenRtc.connect": ["mend.screen.connect_viewer", "connect screen webrtc viewer"],
  "ScreenRecorder.start": ["mend.screen.start_recording", "start screen recording"],
  "ScreenRecorder.stop": ["mend.screen.stop_recording", "stop screen recording"],
  "SessionEngine.wakeScreen": ["mend.screen.wake", "wake session screen"],
  // page
  "SessionPages.publish": ["mend.page.publish", "publish session page"],
  // feature map
  "FeatureInterviews.ask": ["mend.feature_map.ask", "ask interview question"],
  "FeatureInterviews.proposeOutline": ["mend.feature_map.propose_outline", "propose map outline"],
  "FeatureInterviews.reading": ["mend.feature_map.record_reading", "record sources agent read"],
  settleInterviewRequest: ["mend.feature_map.settle_answer", "write answer into charter"],
  writeFeatureMap: ["mend.feature_map.write", "write feature map document"],
  // store
  "StoreWorktrees.createLocalWorktree": [
    "mend.store.add_local_worktree",
    "add local-mode worktree",
  ],
  "StoreWorktrees.createWorktree": ["mend.store.add_worktree", "add git worktree"],
  "StoreRepositories.adopt": ["mend.store.adopt_repository", "clone repository into store"],
  "StoreRepositories.copyRepository": [
    "mend.store.copy_repository",
    "copy repository between projects",
  ],
  "StoreRepositories.removeRepository": [
    "mend.store.remove_repository",
    "remove a project's repository files",
  ],
  "mend.project.add_repository": ["mend.project.add_repository", "add repository to project"],
  "GitOpsRunner.blame": ["mend.store.blame_file", "blame file at ref"],
  "StoreRemotes.cloneReference": ["mend.store.clone_reference", "clone reference repository"],
  "StoreRepositories.createRepository": [
    "mend.store.create_repository",
    "create new project repository",
  ],
  "StoreRepositories.freshenBase": ["mend.store.fetch_base", "fetch base from origin"],
  "StoreRepositories.refreshFromOrigin": ["mend.store.fetch_origin", "fetch all origin branches"],
  "StoreRemotes.refreshReference": ["mend.store.refresh_reference", "refresh reference repository"],
  "StoreRepositories.removeProjectStore": ["mend.store.remove_project", "remove project store"],
  "StoreRemotes.removeReference": ["mend.store.remove_reference", "remove reference repository"],
  "StoreWorktrees.resolveBase": ["mend.store.resolve_base", "resolve session base commit"],
  "StoreReads.grep": ["mend.store.search_files", "search files with grep"],
  "mend.project.sweep_unsettled_repositories": [
    "mend.store.settle_repositories",
    "settle unclaimed store repositories",
  ],
  // dotfiles
  "DotfilesStore.snapshot": ["mend.dotfiles.save_snapshot", "save synced dotfiles snapshot"],
  "SessionEngine.applyPersonDotfiles": ["mend.dotfiles.apply_person", "apply dotfiles at launch"],
  // folder
  "FolderStore.create": ["mend.folder.create", "create organization folder"],
  "FolderStore.remove": ["mend.folder.remove", "remove organization folder"],
  // mend acp's live copy of a session's files into the person's folder (ADR 0029)
  "Mirror.attach": ["mend.worktree.start_copy", "start live file copy"],
  "Mirror.pass": ["mend.worktree.copy_files", "copy session files locally"],
  // project
  "ProjectCreation.createNew": ["mend.project.create", "create named project"],
  "DependencyInstaller.install": [
    "mend.project.install_dependencies",
    "install project dependencies",
  ],
  "RemovedProjects.restore": ["mend.project.restore", "restore removed project"],
  "InstallRunner.run": ["mend.project.run_install_session", "run dependency install session"],
  // handoff
  "ConversationImport.importAs": ["mend.handoff.import_conversation", "import agent conversation"],
  "HandoffStart.provision": ["mend.handoff.provision_session", "provision handoff session"],
  "ConversationImport.land": ["mend.handoff.save_conversation", "save imported conversation"],
  "mend.store.sweep_handoff_quarantines": [
    "mend.handoff.sweep_quarantines",
    "remove stale handoff quarantines",
  ],
  // slack
  "ThreadProjectReader.read": ["mend.slack.choose_project", "choose project for thread"],
  "SlackRunner.runMention": ["mend.slack.handle_mention", "handle slack mention"],
  "SlackRunner.landFromThread": ["mend.slack.land_change", "land change from thread"],
  "SlackReporter.baseline": ["mend.slack.record_baseline", "record live thread baseline"],
  "mend.slack.reconcile_proof": [
    "mend.slack.requeue_proof_deliveries",
    "requeue pending proof deliveries",
  ],
  "SlackRunner.runLinked": ["mend.slack.run_linked_mention", "run mention after linking"],
  "SlackRunner.startFor": ["mend.slack.start_session", "start session from slack"],
  "SlackRunner.stopSwitched": ["mend.slack.stop_replaced_session", "stop replaced session"],
  "SlackReporter.look": ["mend.slack.update_thread", "update session slack thread"],
  // notification
  "SessionNotifier.observe": ["mend.notification.check_session", "check session for notifications"],
  "ExpoPushSender.send": ["mend.notification.send_push", "send expo push notifications"],
  // member
  "OrganizationInvitationsRepo.acceptInvitation": [
    "mend.member.accept_invitation",
    "accept organization invitation",
  ],
  "OrganizationsRepo.bootstrapFirstAccount": [
    "mend.member.bootstrap_owner",
    "make first account owner",
  ],
  "MemberRemoval.remove": ["mend.member.remove", "remove organization member"],
  "NodeRevoker.attempt": ["mend.member.revoke_nodes", "revoke member compute nodes"],
  "NodeRevoker.sweep": ["mend.member.sweep_node_revocations", "sweep due compute node revocations"],
  "SshKeyRevoker.attempt": ["mend.member.revoke_ssh_keys", "revoke member ssh keys"],
  "SshKeyRevoker.sweep": ["mend.member.sweep_ssh_revocations", "sweep due ssh revocations"],
  // signer
  "AgentBridge.attach": ["mend.signer.connect", "connect key share signer"],
  // inference
  readFeatureUpdate: ["mend.project.read_feature_update", "read feature update"],
  "InferenceProvider.respond": ["mend.inference.call_model", "run model exchange"],
  "InferenceProvider.runTool": ["mend.inference.run_tool", "run model tool call"],
  // mcp
  "CodexMcpApps.callTool": ["mend.mcp.call_app_tool", "call mcp app tool"],
  "CodexMcpApps.listTools": ["mend.mcp.list_app_tools", "list mcp app tools"],
  "CodexMcpApps.readResource": ["mend.mcp.read_app_resource", "read mcp app resource"],
  // sealant
  "PersonLayoutPlatform.sshAsOwnerFor": [
    "mend.sealant.bind_ssh_owner",
    "bind launcher for remote ssh",
  ],
  "BoatKeyFullChecks.run": ["mend.sealant.check_boat_key", "run full boat key check"],
  "SealantControlPlane.connectionCheck": [
    "mend.sealant.check_connection",
    "check sealant connection",
  ],
  "SealantClients.connect": ["mend.sealant.connect_account", "connect agent login account"],
  "SealantNodes.pair": ["mend.sealant.create_node_pairing", "create compute node pairing"],
  "SealantNodes.list": ["mend.sealant.list_nodes", "list paired compute nodes"],
  "SealantNodes.get": ["mend.sealant.get_node", "read paired compute node"],
  "SealantNodes.revoke": ["mend.sealant.revoke_node", "revoke paired compute node"],
  "SealantNodes.listTunnels": [
    "mend.sealant.list_node_tunnels",
    "list paired node resource tunnels",
  ],
  "SealantNodes.getTunnel": ["mend.sealant.get_node_tunnel", "read paired node resource tunnel"],
  "SealantNodes.rotateTunnelKeys": [
    "mend.sealant.rotate_node_tunnel_keys",
    "rotate paired node tunnel keys",
  ],
  "SealantNodes.closeTunnel": [
    "mend.sealant.close_node_tunnel",
    "close paired node resource tunnel",
  ],
  "SealantNodes.grantLocalTicket": [
    "mend.sealant.grant_node_local_ticket",
    "grant node local ticket",
  ],
  "SealantNodes.renewLocalTicket": [
    "mend.sealant.renew_node_local_ticket",
    "renew node local ticket",
  ],
  "SealantNodes.revokeLocalTickets": [
    "mend.sealant.revoke_node_local_tickets",
    "revoke node local tickets",
  ],
  "SealantNodes.sendFenceNotice": ["mend.sealant.send_node_fence_notice", "send node fence notice"],
  "SealantNodes.exportPreservation": [
    "mend.sealant.export_node_preservation",
    "export node preservation",
  ],
  "SealantNodes.discardPreservation": [
    "mend.sealant.discard_node_preservation",
    "discard node preservation",
  ],
  "LocalAttachTickets.authorize": [
    "mend.session.authorize_local_ticket",
    "authorize local attach ticket",
  ],
  "LocalAttachTickets.issue": ["mend.session.issue_local_ticket", "issue local attach ticket"],
  "LocalAttachTickets.renew": ["mend.session.renew_local_ticket", "renew local attach ticket"],
  "LocalAttachTickets.revokeBySshKey": [
    "mend.session.revoke_local_tickets_ssh_key",
    "revoke ssh local tickets",
  ],
  "LocalAttachTickets.revokeForSession": [
    "mend.session.revoke_session_local_tickets",
    "revoke session local tickets",
  ],
  "LocalAttachTickets.revokeAllForUser": [
    "mend.session.revoke_user_local_tickets",
    "revoke user local tickets",
  ],
  "ReadOnlyPreviews.bootReadOnlyLaunch": [
    "mend.preview.boot_server_preview",
    "boot read-only server preview workspace",
  ],
  "ReadOnlyPreviews.start": ["mend.preview.start_server_preview", "start read-only server preview"],
  "ReadOnlyPreviews.stop": ["mend.preview.stop_server_preview", "stop read-only server preview"],
  "SealantWorkspaces.createWorkspace": [
    "mend.sealant.create_workspace",
    "create sealant workspace",
  ],
  "SealantWorkspaces.findWorkspaceByKey": [
    "mend.sealant.find_workspace",
    "find workspace by launch key",
  ],
  "SealantClients.inspectImage": ["mend.sealant.inspect_image", "inspect workspace image"],
  "SealantProcesses.forwardTarget": ["mend.sealant.open_forward", "open workspace port forward"],
  "SealantProcesses.openSession": ["mend.sealant.open_session", "open sealant session"],
  "PersonLayoutPlatform.postCredentials": [
    "mend.sealant.put_credentials",
    "write logins through sealant",
  ],
  "SealantCaptures.captureStatus": [
    "mend.sealant.read_capture_status",
    "read sealant capture status",
  ],
  "SealantRuns.recordCommands": ["mend.sealant.read_command_record", "read run command record"],
  "SealantRuns.readRun": ["mend.sealant.read_run", "read sealant run"],
  "SealantRuns.recordAudit": ["mend.sealant.read_run_audit", "read run record for audit"],
  "SealantRuns.runChanges": ["mend.sealant.read_run_changes", "read run changes"],
  "SealantRuns.recordScrollback": ["mend.sealant.read_scrollback", "read process scrollback"],
  "SealantProcesses.sessionStatus": [
    "mend.sealant.read_session_status",
    "read sealant session status",
  ],
  "SealantProcesses.attachSession": [
    "mend.sealant.attach_session",
    "attach sealant session socket",
  ],
  "SealantProcesses.closeSession": ["mend.sealant.close_session", "hang up a sealant session"],
  "SealantProcesses.writeSession": ["mend.sealant.write_session", "send input to sealant session"],
  "SealantProcesses.execSync": ["mend.sealant.exec_sync", "run short sealant command"],
  "SealantProcesses.sessionOutput": [
    "mend.sealant.read_session_output",
    "read sealant session output",
  ],
  "SealantWorkspaces.workspaceStatus": ["mend.sealant.read_workspace", "read sealant workspace"],
  "SealantWorkspaces.restartWorkspace": [
    "mend.sealant.restart_workspace",
    "restart sealant workspace",
  ],
  "SealantWorkspaceAccess.putCredentials": [
    "mend.sealant.put_workspace_credentials",
    "write logins into a home",
  ],
  "SealantWorkspaceAccess.applyDotfiles": [
    "mend.sealant.apply_dotfiles",
    "apply dotfiles as person",
  ],
  "SealantRuns.runHarness": ["mend.sealant.run_harness", "run harness to completion"],
  "PersonLayoutPlatform.sshAsRoot": ["mend.sealant.set_ssh_root", "set remote ssh to root"],
  "SealantWorkspaces.expireWorkspace": [
    "mend.sealant.set_workspace_expiry",
    "set sealant workspace expiry",
  ],
  "SealantRuns.startHarness": ["mend.sealant.start_harness", "start harness run"],
  "SealantWorkspaces.stopWorkspace": ["mend.sealant.stop_workspace", "stop sealant workspace"],
  "SealantRuns.waitRun": ["mend.sealant.wait_run", "wait for sealant run"],
  // gateway
  "GatewayAuth.authenticate": [
    "mend.gateway.authenticate_bearer",
    "authenticate gateway bearer token",
  ],
  "PersonHub.createProject": ["mend.gateway.create_project", "create project from gateway"],
  "GatewayAuth.exchange": ["mend.gateway.exchange_code", "exchange code for token"],
  "MendClient.connectedAccounts": [
    "mend.gateway.list_connected_accounts",
    "list connected agent logins",
  ],
  "AttachmentUploads.remove": ["mend.gateway.remove_image_upload", "remove uploaded image"],
  // github
  "GithubApi.get": ["mend.github.request", "request github rest api"],
  // job
  "JobRunner.enqueue": ["mend.job.enqueue", "enqueue job"],
  "mend.job.process": ["mend.job.process", "process queued job"],
  // run
  "Dispatcher.tick": ["mend.run.poll_queued_issues", "poll queued issues"],
  "RunStarter.resume": ["mend.run.resume", "resume unsettled issue runs"],
  "RunStarter.startOnChange": ["mend.run.start_follow_up", "start follow-up issue run"],
  "RunStarter.startVerification": ["mend.run.start_verification", "start verification run"],
};

/**
 * Spans a library names inside Mend's processes, by the library's name for them: the same
 * convention, kept apart because no source of Mend's names them.
 */
export const LIBRARY_SPAN_NAMES: Readonly<
  Record<string, readonly [name: string, description: string]>
> = {
  // drizzle-orm's Effect driver, once as a process opens its database.
  "PgDrizzle.make": ["mend.db.open_client", "open database client"],
};
