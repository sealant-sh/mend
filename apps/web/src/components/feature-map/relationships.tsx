import type { FeatureMap, MapBug, MapChange } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { Textarea } from "@mend/ui/components/ui/textarea";
import { useBlocker } from "@tanstack/react-router";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";

import { changeLinks, isOpen, shortId } from "./model.ts";

interface Actions {
  map: FeatureMap;
  change: MapChange;
  close: () => void;
  busy: boolean;
  error: string;
}

function useDismiss(dirty: boolean, busy: boolean, close: () => void) {
  function discard() {
    return dirty && !busy && !window.confirm("Discard your edits?");
  }
  useBlocker({ shouldBlockFn: discard, enableBeforeUnload: () => dirty && !busy });
  return () => {
    if (!busy && !discard()) close();
  };
}

export function EditLinks({
  map,
  change,
  busy,
  error,
  close,
  save,
  openBug,
}: Actions & {
  save: (map: FeatureMap) => void;
  openBug: (id: string) => void;
}) {
  const linked = [
    ...change.features,
    ...map.bugs.filter((b) => b.fixes.includes(change.id)).map((b) => b.id),
  ];
  const [picked, setPicked] = useState(linked);
  const [search, find] = useState("");
  const [removing, remove] = useState("");
  const dirty = picked.length !== linked.length || linked.some((id) => !picked.includes(id));
  const dismiss = useDismiss(dirty, busy, close);
  const options = [
    ...map.features
      .filter((f) => !f.archived || linked.includes(f.id))
      .map((f) => ({ id: f.id, title: f.name, closed: false, kind: "Feature" })),
    ...map.bugs.map((b) => ({
      id: b.id,
      title: shortId(map, b) + " · " + b.title,
      closed: !isOpen(b),
      kind: "Bug",
    })),
  ];
  const visible = options.filter((o) =>
    o.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const unlink = options.find((o) => o.id === removing);
  if (unlink)
    return (
      <Overlay
        fullHeightOnPhone
        open
        showCloseButton={false}
        title="Unlink"
        size="sm"
        onOpenChange={() => remove("")}
        footer={
          <>
            <Button variant="outline" onClick={() => remove("")}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setPicked(picked.filter((id) => id !== removing));
                remove("");
              }}
            >
              Remove link
            </Button>
          </>
        }
      >
        Unlink “{unlink.title}” from “{change.title}”? Both records and their history will remain.
        Save links to apply this edit.
      </Overlay>
    );
  return (
    <Overlay
      fullHeightOnPhone
      open
      showCloseButton={false}
      title="Edit change links"
      size="md"
      description={change.title}
      onOpenChange={dismiss}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          {error && (
            <p className="w-full text-destructive" role="alert">
              {error}
            </p>
          )}
          <Button variant="outline" disabled={busy} onClick={dismiss}>
            Cancel
          </Button>
          <Button
            disabled={!dirty || busy}
            onClick={() =>
              save(
                changeLinks(
                  map,
                  change.id,
                  picked.filter((id) => map.features.some((f) => f.id === id)),
                  picked,
                ),
              )
            }
          >
            Save links
          </Button>
        </div>
      }
    >
      <Input
        aria-label="Search features and bugs"
        placeholder="Search features and bugs"
        value={search}
        onChange={(e) => find(e.target.value)}
      />
      {!visible.length && <p>No matches. Try another name or bug ID.</p>}
      {visible.map((o) => {
        const checked = picked.includes(o.id);
        const closed = o.closed && !linked.includes(o.id);
        return (
          <div key={o.id} className="flex min-h-11 items-center gap-2 border-b py-2">
            <label className="flex min-w-0 flex-1 items-center gap-3 break-words max-lg:min-h-11">
              <input
                type="checkbox"
                checked={checked}
                disabled={closed || busy}
                onChange={() => {
                  if (checked && linked.includes(o.id)) remove(o.id);
                  else setPicked(checked ? picked.filter((id) => id !== o.id) : [...picked, o.id]);
                }}
              />
              <span>
                <span className="block text-meta text-muted-foreground">{o.kind}</span>
                {o.title}
              </span>
            </label>
            {closed && (
              <Button
                variant="link"
                disabled={busy}
                onClick={() => {
                  if (!dirty || window.confirm("Discard edits and open this report?"))
                    openBug(o.id);
                }}
              >
                Open to reopen
              </Button>
            )}
          </div>
        );
      })}
    </Overlay>
  );
}

const outcomes = ["Fixed", "Dismissed", "Won’t fix", "Duplicate"] as const;
type Decision = { state: (typeof outcomes)[number]; note: string; duplicate: string };
const blank: Decision = { state: "Fixed", note: "", duplicate: "" };

export function ReviewResolution({
  map,
  change,
  close,
  busy,
  error,
  by,
  save,
}: Actions & {
  by: string;
  save: (map: FeatureMap) => Promise<boolean>;
}) {
  const [drafts, set] = useState<Readonly<Record<string, Decision>>>({});
  const [selected, select] = useState(
    () => map.bugs.find((b) => b.fixes.includes(change.id) && isOpen(b))?.id,
  );
  const [kept, keep] = useState<string[]>([]);
  const dismiss = useDismiss(Object.keys(drafts).length > 0, busy, close);
  function reset(id: string) {
    set((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }
  function record(report: MapBug, d: Decision) {
    const event = {
      state: d.state,
      at: Date.now(),
      by,
      note: d.note.trim(),
      duplicate: d.state === "Duplicate" ? d.duplicate : null,
    };
    void save({
      ...map,
      bugs: map.bugs.map((b) =>
        b.id === report.id ? { ...b, history: [...b.history, event] } : b,
      ),
    }).then((ok) => {
      if (ok) {
        reset(report.id);
        select(
          map.bugs.find(
            (b) =>
              b.id !== report.id &&
              b.fixes.includes(change.id) &&
              isOpen(b) &&
              !kept.includes(b.id),
          )?.id,
        );
      }
      return ok;
    });
  }
  return (
    <Overlay
      fullHeightOnPhone
      open
      showCloseButton={false}
      size="md"
      title="Review resolution"
      description={shortId(map, change) + " · " + change.title}
      onOpenChange={dismiss}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {error && (
            <p role="alert" className="w-full text-destructive">
              {error}
            </p>
          )}
          <Button disabled={busy} onClick={dismiss}>
            Done
          </Button>
        </div>
      }
    >
      {map.bugs
        .filter((b) => b.fixes.includes(change.id))
        .map((b) => {
          const d = drafts[b.id] ?? blank;
          function update(patch: Partial<Decision>) {
            set({ ...drafts, [b.id]: { ...d, ...patch } });
          }
          return (
            <section key={b.id} className="grid gap-2 border-b py-4 last:border-none">
              <button
                type="button"
                className="flex items-center justify-between gap-2 text-left font-medium max-lg:min-h-11"
                aria-expanded={selected === b.id}
                onClick={() => select(selected === b.id ? undefined : b.id)}
              >
                <span>
                  {shortId(map, b)} · {b.title}
                </span>
                <span className="text-meta text-muted-foreground">
                  {kept.includes(b.id) ? "Kept open" : b.history.at(-1)?.state}
                </span>
              </button>
              <p className="text-meta text-muted-foreground">
                {change.checks?.findLast((c) => c.review?.bugs.includes(b.id))?.review?.note ??
                  "No matching reproduction"}
              </p>
              {selected === b.id && (
                <>
                  <p className="text-muted-foreground">{b.target || "No target specified"}</p>
                  <p className="whitespace-pre-wrap">{b.reproduction || b.description}</p>
                  {!isOpen(b) ? (
                    <p>
                      {b.history.at(-1)?.state} · {b.history.at(-1)?.note}
                    </p>
                  ) : kept.includes(b.id) ? (
                    <Button
                      variant="link"
                      className="justify-self-start"
                      onClick={() => keep(kept.filter((id) => id !== b.id))}
                    >
                      Kept open · Review again
                    </Button>
                  ) : (
                    <>
                      <NativeSelect
                        aria-label={"Resolution for " + b.title}
                        value={d.state}
                        onChange={(e) =>
                          update({ state: outcomes.find((s) => s === e.target.value) ?? "Fixed" })
                        }
                      >
                        {outcomes.map((s) => (
                          <option key={s}>{s}</option>
                        ))}
                      </NativeSelect>
                      {d.state === "Duplicate" && (
                        <NativeSelect
                          aria-label="Original report"
                          value={d.duplicate}
                          onChange={(e) => update({ duplicate: e.target.value })}
                        >
                          <option value="">Choose original report</option>
                          {map.bugs
                            .filter((o) => o.id !== b.id && isOpen(o))
                            .map((o) => (
                              <option key={o.id} value={o.id}>
                                {shortId(map, o)} · {o.title}
                              </option>
                            ))}
                        </NativeSelect>
                      )}
                      <Textarea
                        aria-label={"Resolution note for " + b.title}
                        placeholder="Resolution note (required)"
                        value={d.note}
                        maxLength={24000}
                        onChange={(e) => update({ note: e.target.value })}
                      />
                      <div className="flex flex-wrap justify-between gap-2">
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => {
                            reset(b.id);
                            keep([...kept, b.id]);
                          }}
                        >
                          Keep open
                        </Button>
                        <Button
                          disabled={
                            busy ||
                            !d.note.trim() ||
                            (d.state === "Duplicate" &&
                              !map.bugs.some((other) => other.id === d.duplicate && isOpen(other)))
                          }
                          onClick={() => record(b, d)}
                        >
                          {d.state === "Fixed" ? "Mark fixed" : "Save resolution"}
                        </Button>
                      </div>
                    </>
                  )}
                </>
              )}
            </section>
          );
        })}
    </Overlay>
  );
}
