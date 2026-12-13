import type { MapBug, MapReview } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { useState } from "react";

export type Decision = Pick<MapReview, "verdict" | "note" | "bugs" | "checkpoint" | "session">;

export function CheckReview({
  bugs,
  checkpoint,
  session,
  review,
  allowPass,
}: {
  bugs: readonly MapBug[];
  checkpoint: string;
  session: string;
  review: (d: Decision) => void;
  allowPass: boolean;
}) {
  const [chosen, set] = useState<readonly string[]>([]);
  const [note, write] = useState("");
  const [verdict, select] = useState<MapReview["verdict"]>("Incomplete");
  const [confirmed, confirm] = useState(false);
  const pass = verdict === "Passed";
  return (
    <details className="rounded-md border p-3">
      <summary className="cursor-pointer font-medium">Review result</summary>
      <div className="mt-2 grid gap-3">
        <NativeSelect
          aria-label="Check result"
          value={verdict}
          onChange={(e) =>
            select(
              e.target.value === "Passed"
                ? "Passed"
                : e.target.value === "Failed"
                  ? "Failed"
                  : "Incomplete",
            )
          }
        >
          <option>Incomplete</option>
          <option>Failed</option>
          <option disabled={!allowPass}>Passed</option>
        </NativeSelect>
        {!allowPass && (
          <span className="text-meta text-muted-foreground">
            A pass needs a completed check and proof on the current checkpoint.
          </span>
        )}
        {pass && (
          <>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => confirm(e.target.checked)}
              />
              I checked every required scenario. The files, environment and check settings still
              match.
            </label>
            {bugs.map((b) => (
              <label key={b.id} className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={chosen.includes(b.id)}
                  onChange={(e) =>
                    set(e.target.checked ? [...chosen, b.id] : chosen.filter((id) => id !== b.id))
                  }
                />
                <span>
                  Reproduced and verified · {b.title} · {b.target}
                  <br />
                  {b.reproduction}
                  {b.autoClose && <strong> · Mark fixed</strong>}
                </span>
              </label>
            ))}
          </>
        )}
        <Input
          aria-label="Check notes"
          placeholder={pass ? "What passed?" : "What failed or was missed?"}
          maxLength={240}
          value={note}
          onChange={(e) => write(e.target.value)}
        />
        <Button
          disabled={!note.trim() || (pass && (!confirmed || !allowPass))}
          onClick={() =>
            review({ session, checkpoint, verdict, note: note.trim(), bugs: pass ? chosen : [] })
          }
        >
          Save result
        </Button>
      </div>
    </details>
  );
}
