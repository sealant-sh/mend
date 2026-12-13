import { instructions } from "@mend/domain/workbench";
import type { MapStep, MapAssignment, MapFeature } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useTRPC } from "#/lib/trpc";

import { assignment, step, stepsFor } from "./model.ts";

export function Workflow({
  steps,
  set,
  goal,
}: {
  steps: readonly MapStep[];
  set: (v: readonly MapStep[]) => void;
  goal: string;
}) {
  const trpc = useTRPC();
  const catalog = useQuery(trpc.harnesses.models.queryOptions(undefined, { retry: false }));
  const [saved, remember] = useState<readonly MapStep[]>([]);
  const single =
    steps.length === 1 && steps[0]?.name === "Session" && steps[0].sessions.length === 1;
  function preset(name: MapFeature["preset"]) {
    if (name === "Single session") {
      remember(steps);
      set(stepsFor(name));
      return;
    }
    if (!single && !window.confirm("Replace these steps with the preset?")) return;
    set(single && saved.length ? saved : stepsFor(name));
  }
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="mr-auto">How to run</strong>
        <Button variant={single ? "secondary" : "ghost"} onClick={() => preset("Single session")}>
          Single session
        </Button>
        <Button variant={single ? "ghost" : "secondary"} onClick={() => preset("Build")}>
          Workflow
        </Button>
      </div>
      {!single && (
        <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
          Presets
          <Button variant="outline" onClick={() => preset("Build")}>
            Build
          </Button>
          <Button variant="outline" onClick={() => preset("Quick fix")}>
            Quick fix
          </Button>
        </div>
      )}
      {steps.map((s, i) => {
        const change = (v: MapStep) => set(steps.with(i, v));
        return (
          <div className="grid min-w-0 gap-2 border-t pt-3" key={s.id}>
            {!single && (
              <div className="flex items-center gap-2">
                {i + 1}
                <Input
                  required
                  maxLength={240}
                  aria-label={"Step " + (i + 1)}
                  value={s.name}
                  onChange={(e) =>
                    change({
                      ...s,
                      name: e.target.value,
                      sessions: s.sessions.map((a) =>
                        a.name === s.name ? { ...a, name: e.target.value } : a,
                      ),
                    })
                  }
                />
                <Button
                  variant="ghost"
                  aria-label="Move step up"
                  disabled={!i}
                  onClick={() => {
                    const prev = steps[i - 1];
                    if (prev) set(steps.with(i - 1, s).with(i, prev));
                  }}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  variant="ghost"
                  aria-label="Remove step"
                  onClick={() => {
                    if (steps.length > 1) set(steps.filter((_, index) => index !== i));
                    else if (window.confirm("Switch to a single session?"))
                      preset("Single session");
                  }}
                >
                  <Trash2Icon />
                </Button>
              </div>
            )}
            {!single && (
              <details>
                <summary className="cursor-pointer text-meta text-muted-foreground">
                  Advanced settings ·{" "}
                  {s.gate === "automatic"
                    ? "Continue automatically"
                    : s.gate === "check"
                      ? "Live check required"
                      : "Wait for approval"}
                </summary>
                <label htmlFor={s.id}>
                  After this step
                  <NativeSelect
                    id={s.id}
                    aria-label="After this step"
                    value={s.gate ?? "manual"}
                    onChange={(e) =>
                      change({
                        ...s,
                        gate:
                          e.target.value === "automatic"
                            ? "automatic"
                            : e.target.value === "check"
                              ? "check"
                              : "manual",
                      })
                    }
                  >
                    <option value="manual">Wait for approval</option>
                    <option value="automatic">Continue automatically</option>
                    <option value="check">Require a live check</option>
                  </NativeSelect>
                </label>
              </details>
            )}
            {s.sessions.map((a, j) => {
              const update = (patch: Partial<MapAssignment>) =>
                change({ ...s, sessions: s.sessions.with(j, { ...a, ...patch }) });
              const models =
                catalog.isPending || catalog.isError
                  ? []
                  : (catalog.data.find((item) => item.harness === a.harness)?.models ?? []);
              return (
                <div key={a.id} className="grid min-w-0 gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {s.sessions.length > 1 && (
                      <>
                        <span className="text-meta text-muted-foreground">
                          {j ? "Supporting" : "Orchestrator"}
                        </span>
                        <Input
                          required
                          maxLength={240}
                          className="min-w-28 flex-1"
                          aria-label="Session name"
                          value={a.name}
                          onChange={(e) => update({ name: e.target.value })}
                        />
                      </>
                    )}
                    <NativeSelect
                      aria-label="Agent"
                      value={a.harness}
                      onChange={(e) =>
                        update({
                          harness: e.target.value === "claude" ? "claude" : "codex",
                          model: "",
                        })
                      }
                    >
                      <option value="codex">Codex</option>
                      <option value="claude">Claude Code</option>
                    </NativeSelect>
                    <NativeSelect
                      aria-label="Model"
                      className="min-w-28 flex-1"
                      value={a.model}
                      onChange={(e) => update({ model: e.target.value })}
                    >
                      <option value="">Default model</option>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </NativeSelect>
                    {j > 0 && (
                      <Button
                        variant="ghost"
                        aria-label="Move session up"
                        onClick={() => {
                          const prior = s.sessions[j - 1];
                          if (
                            prior &&
                            (j !== 1 || window.confirm("Make " + a.name + " the orchestrator?"))
                          )
                            change({ ...s, sessions: s.sessions.with(j - 1, a).with(j, prior) });
                        }}
                      >
                        <ArrowUpIcon />
                      </Button>
                    )}
                    {j === 0 && s.sessions.length > 1 && (
                      <Button
                        variant="ghost"
                        aria-label="Remove orchestrator"
                        onClick={() => {
                          if (
                            window.confirm(
                              "Keep " +
                                s.sessions[1]?.name +
                                " as the lead and remove " +
                                a.name +
                                "?",
                            )
                          )
                            change({ ...s, sessions: s.sessions.slice(1) });
                        }}
                      >
                        <Trash2Icon />
                      </Button>
                    )}
                    {j > 0 && (
                      <Button
                        variant="ghost"
                        aria-label="Remove supporting session"
                        onClick={() =>
                          change({ ...s, sessions: s.sessions.filter((_, index) => index !== j) })
                        }
                      >
                        <Trash2Icon />
                      </Button>
                    )}
                  </div>
                  <details>
                    <summary className="cursor-pointer text-meta text-muted-foreground">
                      Edit prompt
                    </summary>
                    <Textarea
                      aria-label="Session prompt"
                      rows={5}
                      maxLength={24000}
                      value={instructions(goal, s, j)}
                      onChange={(e) => update({ prompt: e.target.value })}
                    />
                    <Button
                      variant="ghost"
                      onClick={() => {
                        if (window.confirm("Reset this prompt to match the goal?"))
                          update({ prompt: "" });
                      }}
                    >
                      Reset prompt
                    </Button>
                  </details>
                </div>
              );
            })}
            {!single && (
              <Button
                variant="ghost"
                disabled={s.sessions.length >= 12}
                className="justify-self-start"
                onClick={() =>
                  change({
                    ...s,
                    sessions: [...s.sessions, assignment("Support " + s.sessions.length)],
                  })
                }
              >
                <PlusIcon />
                Add supporting session
              </Button>
            )}
          </div>
        );
      })}
      {!single && (
        <>
          <Button variant="outline" onClick={() => set([...steps, step("New step")])}>
            <PlusIcon />
            Add step
          </Button>
          <p className="text-meta text-muted-foreground">
            Each step starts its sessions together in one worktree. Choose how each step continues
            in Advanced settings.
          </p>
        </>
      )}
    </div>
  );
}
