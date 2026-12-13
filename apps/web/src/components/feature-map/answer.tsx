import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { QuestionComposer } from "#/components/session/request-card";
import { requestView } from "#/lib/conversation";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

export function Answer({ row, canAnswer }: { row: ProjectSessionRow; canAnswer: boolean }) {
  const trpc = useTRPC();
  const [words, write] = useState("");
  const read = useQuery(
    trpc.sessions.historyRequests.queryOptions(
      { id: row.id, cursor: null, limit: 30 },
      { enabled: row.status.lump === "wait", refetchInterval: 3500 },
    ),
  );
  const pending =
    read.isPending || read.isError
      ? undefined
      : read.data.requests.find((r) => r.status === "pending");
  if (pending?.questions?.length && canAnswer)
    return (
      <div className="grid w-full gap-2">
        <QuestionComposer
          key={pending.id}
          request={requestView(pending)}
          facts={{ session: { id: row.id } }}
          size="default"
          base={{
            id: "change-reply",
            label: "Answer",
            value: words,
            onValueChange: write,
            blocked: false,
          }}
        />
      </div>
    );
  return (
    <div className="grid gap-1">
      {pending && <strong>{pending.title}</strong>}
      <Link className="text-primary" {...sessionLink(row.id)} target="_blank">
        {row.status.lump === "idle" ? "Continue in " : "Answer in "}
        {row.title}
      </Link>
    </div>
  );
}
