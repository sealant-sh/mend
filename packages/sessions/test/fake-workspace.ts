import type { PlatformRun, WorkspaceExecReading, WorkspaceRef } from "@mend/sealant";

/** What an exec's answer names as its run: completed, exit 0. Nothing reads it further. */
export const fakeExecRun: PlatformRun = {
  id: "run-exec",
  status: "completed",
  exitCode: 0,
  errorMessage: null,
};

/** An exec's answer, as `SealantProcesses.exec` gives it. */
export const execAnswer = (stdout: string, exitCode = 0, stderr = ""): WorkspaceExecReading => ({
  exitCode,
  stdout,
  stderr,
  runId: fakeExecRun.id,
});

/** A workspace as Mend holds one between calls: its id, for a faked platform to answer about. */
export const fakeWorkspace = (id = "workspace-1"): WorkspaceRef => ({ id });
