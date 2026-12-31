import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@mend/ui/components/ui/empty";
import { TerminalSquare } from "lucide-react";

/**
 * Home. Sessions and projects come to the console in the pieces after this one
 * (docs/blood-phase4.md, 4.2a); until then home says where they are.
 */
export function HomePage() {
  return (
    <div className="mx-auto flex min-h-[60dvh] w-full max-w-conversation flex-col justify-center px-5 py-10">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <TerminalSquare aria-hidden />
          </EmptyMedia>
          <EmptyTitle>
            <h1 tabIndex={-1} data-page-title className="outline-none">
              No sessions here yet
            </h1>
          </EmptyTitle>
          <EmptyDescription>
            This version of the console signs you in and manages your account. Sessions and projects come in the next one. Until then, start a
            session with <code className="font-mono text-meta">mend codex</code> or <code className="font-mono text-meta">mend claude</code> in a
            terminal.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}
