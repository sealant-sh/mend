---------------------------- MODULE ServerSetup ----------------------------
(*
 * Formal model of Mend's custom-domain server setup bootstrap, crash recovery,
 * explicit port exposure, and Caddy on-demand preview TLS gating.
 *
 * Covered code (see COVERAGE):
 *   - apps/cli/src/server-setup-guide.ts   (6-step fresh flow, extras, DNS loop)
 *   - apps/cli/src/server-setup.ts         (2-step loopback -> account -> Caddy HTTPS bootstrap)
 *   - apps/cli/src/server-account.ts       (createFirstAccount idempotency guard users === "none")
 *   - apps/cli/src/server-edge.ts          (Caddyfile on-demand TLS & SSH port exposure)
 *   - apps/api/src/preview-gateway.ts      (internal /__mend/tls-ask gate)
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Previews,     \* Set of possible preview host labels (e.g. {p1, p2})
  MaxCrashes,   \* Maximum crash/interruption count explored
  Mutants       \* Subset of mutant names; {} is the real code

VARIABLES
  phase,              \* Installer lifecycle phase
  accountCount,       \* Number of bootstrap admin accounts created (0, 1, or 2 under mutant)
  edgeRunning,        \* Whether Caddy is listening on public 80/443
  dnsPointed,         \* Whether DNS A record currently points to this server
  httpsVerified,      \* Whether live HTTPS health answered as this install
  reportedState,      \* Final user-facing status printed by setup
  sshChoice,          \* Whether the operator enabled Workspace SSH
  sshPortOpen,        \* Whether 0.0.0.0:2222 is published
  sshDeclared,        \* Whether workspace-ssh is in MEND_EXPOSURE_DECLARED
  previewsEnabled,    \* Whether the operator enabled Live previews
  keptPreviews,       \* Active kept previews in PreviewsRepo
  issuedUnauthorized, \* True if Caddy issued a cert for a host not approved by tls-ask
  crashes             \* Number of crashes/restarts taken so far

vars == <<
  phase, accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
  sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
  issuedUnauthorized, crashes
>>

HasMutant(m) == m \in Mutants

Phases == {
  "idle",
  "local_bootstrapping",
  "local_running",
  "creating_account",
  "enabling_https",
  "running_https"
}

ReportedStates == {"none", "running_https", "waiting_for_dns", "error"}

TypeOK ==
  /\ phase \in Phases
  /\ accountCount \in 0..2
  /\ edgeRunning \in BOOLEAN
  /\ dnsPointed \in BOOLEAN
  /\ httpsVerified \in BOOLEAN
  /\ reportedState \in ReportedStates
  /\ sshChoice \in BOOLEAN
  /\ sshPortOpen \in BOOLEAN
  /\ sshDeclared \in BOOLEAN
  /\ previewsEnabled \in BOOLEAN
  /\ keptPreviews \subseteq Previews
  /\ issuedUnauthorized \in BOOLEAN
  /\ crashes \in 0..MaxCrashes

Init ==
  /\ phase = "idle"
  /\ accountCount = 0
  /\ edgeRunning = FALSE
  /\ dnsPointed \in BOOLEAN
  /\ httpsVerified = FALSE
  /\ reportedState = "none"
  /\ sshChoice \in BOOLEAN
  /\ sshPortOpen = FALSE
  /\ sshDeclared = FALSE
  /\ previewsEnabled \in BOOLEAN
  /\ keptPreviews = {}
  /\ issuedUnauthorized = FALSE
  /\ crashes = 0

\* Step 1 of two-step public bootstrap: start Mend on 127.0.0.1 only.
StartLocalBootstrap ==
  /\ phase = "idle"
  /\ phase' = "local_bootstrapping"
  /\ reportedState' = "none"
  /\ UNCHANGED <<
       accountCount, edgeRunning, dnsPointed, httpsVerified,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

FinishLocalBootstrap ==
  /\ phase = "local_bootstrapping"
  /\ phase' = "local_running"
  /\ UNCHANGED <<
       accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Step 2 of bootstrap: create first operator account on localhost.
\* Real code checks GET /api/instance (users === "none") before POST /api/auth/sign-up/email.
BeginAccountCreate ==
  /\ phase = "local_running"
  /\ phase' = "creating_account"
  /\ UNCHANGED <<
       accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

AccountCreateSucceeds ==
  /\ phase = "creating_account"
  /\ IF accountCount = 0
     THEN accountCount' = 1
     ELSE IF HasMutant("duplicate-bootstrap-account")
          THEN accountCount' = IF accountCount < 2 THEN accountCount + 1 ELSE 2
          ELSE accountCount' = accountCount
  /\ phase' = "enabling_https"
  /\ UNCHANGED <<
       edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Account creation fails (e.g. DB error or rejected sign-up): ports 80/443 stay closed.
AccountCreateFails ==
  /\ phase = "creating_account"
  /\ phase' = "idle"
  /\ reportedState' = "error"
  /\ UNCHANGED <<
       accountCount, edgeRunning, dnsPointed, httpsVerified,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Mutant-only transition: opens Caddy HTTPS directly from local_running before creating account.
MutantOpenBeforeAccount ==
  /\ HasMutant("open-before-account")
  /\ phase = "local_running"
  /\ edgeRunning' = TRUE
  /\ phase' = "running_https"
  /\ UNCHANGED <<
       accountCount, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Step 3 of bootstrap: enable Caddy HTTPS on 80/443 (and SSH 2222 only if sshChoice is TRUE).
EnableHttps ==
  /\ phase = "enabling_https"
  /\ accountCount >= 1
  /\ edgeRunning' = TRUE
  /\ sshPortOpen' = IF HasMutant("expose-ssh-unasked") THEN TRUE ELSE sshChoice
  /\ sshDeclared' = sshChoice
  /\ phase' = "running_https"
  /\ UNCHANGED <<
       accountCount, dnsPointed, httpsVerified, reportedState,
       sshChoice, previewsEnabled, keptPreviews, issuedUnauthorized, crashes
     >>

\* Asynchronous DNS propagation: DNS may point to this server (or move away) at any time.
DnsUpdates ==
  /\ dnsPointed' = ~dnsPointed
  /\ httpsVerified' = IF dnsPointed' THEN httpsVerified ELSE FALSE
  /\ reportedState' =
       IF ~dnsPointed' /\ reportedState = "running_https"
       THEN "none"
       ELSE reportedState
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, sshChoice, sshPortOpen, sshDeclared,
       previewsEnabled, keptPreviews, issuedUnauthorized, crashes
     >>

\* Caddy obtains a certificate and live HTTPS health check succeeds once edge is running and DNS points here.
VerifyHttpsHealth ==
  /\ phase = "running_https"
  /\ edgeRunning
  /\ dnsPointed
  /\ ~httpsVerified
  /\ httpsVerified' = TRUE
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Final status screen: only claims "running_https" when HTTPS health actually succeeded.
ReportRunningHttps ==
  /\ phase = "running_https"
  /\ reportedState = "none"
  /\ IF HasMutant("claim-live-unverified")
     THEN TRUE
     ELSE (edgeRunning /\ httpsVerified /\ dnsPointed)
  /\ reportedState' = "running_https"
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, httpsVerified,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

ReportWaitingForDns ==
  /\ phase = "running_https"
  /\ reportedState = "none"
  /\ ~httpsVerified
  /\ reportedState' = "waiting_for_dns"
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, httpsVerified,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized, crashes
     >>

\* Crash / interruption at any active setup phase; re-run resumes cleanly from idle.
CrashAndRetry ==
  /\ crashes < MaxCrashes
  /\ phase \in {"local_bootstrapping", "local_running", "creating_account", "enabling_https"}
  /\ crashes' = crashes + 1
  /\ phase' = "idle"
  /\ reportedState' = "none"
  /\ UNCHANGED <<
       accountCount, edgeRunning, dnsPointed, httpsVerified,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews,
       issuedUnauthorized
     >>

\* Preview lifecycle once Mend is running.
CreatePreview(p) ==
  /\ phase = "running_https"
  /\ previewsEnabled
  /\ p \notin keptPreviews
  /\ keptPreviews' = keptPreviews \cup {p}
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, issuedUnauthorized, crashes
     >>

RemovePreview(p) ==
  /\ p \in keptPreviews
  /\ keptPreviews' = keptPreviews \ {p}
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, issuedUnauthorized, crashes
     >>

\* Caddy on-demand TLS ask check for preview host `p`:
\* Real code approves (200) iff previewsEnabled /\ p \in keptPreviews.
CaddyTlsAsk(p) ==
  /\ edgeRunning
  /\ IF HasMutant("skip-tls-ask")
     THEN issuedUnauthorized' = (issuedUnauthorized \/ ~(previewsEnabled /\ p \in keptPreviews))
     ELSE /\ previewsEnabled
          /\ p \in keptPreviews
          /\ issuedUnauthorized' = issuedUnauthorized
  /\ UNCHANGED <<
       phase, accountCount, edgeRunning, dnsPointed, httpsVerified, reportedState,
       sshChoice, sshPortOpen, sshDeclared, previewsEnabled, keptPreviews, crashes
     >>

Next ==
  \/ StartLocalBootstrap
  \/ FinishLocalBootstrap
  \/ BeginAccountCreate
  \/ AccountCreateSucceeds
  \/ AccountCreateFails
  \/ MutantOpenBeforeAccount
  \/ EnableHttps
  \/ DnsUpdates
  \/ VerifyHttpsHealth
  \/ ReportRunningHttps
  \/ ReportWaitingForDns
  \/ CrashAndRetry
  \/ \E p \in Previews : CreatePreview(p)
  \/ \E p \in Previews : RemovePreview(p)
  \/ \E p \in Previews : CaddyTlsAsk(p)

Spec == Init /\ [][Next]_vars

\* ── The 5 Safety Invariants ────────────────────────────────────────────────

\* 1. Ports 80/443 never open before the first operator account exists.
NoPublicOpenRegistration ==
  edgeRunning => accountCount >= 1

\* 2. Setup never claims HTTPS is running unless Caddy is up, DNS points here, and HTTPS health passed.
NoUnverifiedTlsClaim ==
  (reportedState = "running_https") => (edgeRunning /\ httpsVerified /\ dnsPointed)

\* 3. Crash and retry never creates a duplicate bootstrap account or opens HTTPS without one.
CrashRecoveryIdempotency ==
  (accountCount <= 1) /\ (edgeRunning => accountCount = 1)

\* 4. On-demand preview TLS never issues a certificate for an unauthorized or removed preview host.
PreviewTlsGated ==
  ~issuedUnauthorized

\* 5. Workspace SSH port 2222 is never exposed unless the operator explicitly enabled and declared it.
ExplicitPortExposure ==
  sshPortOpen => (sshChoice /\ sshDeclared)

=============================================================================
