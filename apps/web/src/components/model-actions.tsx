import type { SpeedMode } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@mend/ui/components/ui/dropdown-menu";
import { Input } from "@mend/ui/components/ui/input";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { useTRPC } from "#/lib/trpc";

export function useModelActions(harness: string) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const refresh = useMutation(
    trpc.harnesses.refreshModels.mutationOptions({
      onSuccess: (rows) => {
        client.setQueryData(trpc.harnesses.models.queryKey(), rows);
        const source = rows.find((row) => row.harness === harness)?.source;
        toast.add({
          description:
            source === "workspace"
              ? "Models updated from your workspace."
              : source === "cached"
                ? "Showing the last model list from your workspace."
                : "Showing the server’s model list.",
        });
      },
      onError: () =>
        toast.add({
          description: "Couldn’t refresh models. Your current list is still available.",
        }),
    }),
  );
  return { open, setOpen, refresh: () => refresh.mutate(), refreshing: refresh.isPending };
}

type Actions = ReturnType<typeof useModelActions>;
export function ModelActions({ actions }: { readonly actions: Actions }) {
  return (
    <>
      <DropdownMenuItem onClick={() => actions.setOpen(true)}>Enter model ID…</DropdownMenuItem>
      <DropdownMenuItem disabled={actions.refreshing} onClick={actions.refresh}>
        Refresh models
      </DropdownMenuItem>
    </>
  );
}

export function CustomModel({
  actions,
  pick,
}: {
  readonly actions: Actions;
  readonly pick: (id: string) => void;
}) {
  const [input, setInput] = useState("");
  const id = input.trim();
  const valid = /^[^\p{C}\s-][^\p{C}\s]{0,199}$/u.test(id);
  const form = useId();
  const close = () => {
    setInput("");
    actions.setOpen(false);
  };
  return (
    <Overlay
      open={actions.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      size="sm"
      title="Enter model ID"
      description="Use the exact ID your provider accepts. Mend can’t check access until you send a message."
      footer={
        <>
          <Button variant="outline" type="button" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form={form} disabled={!valid}>
            Use model
          </Button>
        </>
      }
    >
      <form
        id={form}
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) {
            pick(id);
            close();
          }
        }}
      >
        <Input
          aria-label="Model ID"
          placeholder="Model ID"
          maxLength={200}
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
      </form>
    </Overlay>
  );
}

export function SpeedChoices({
  speeds,
  speed,
  pick,
}: {
  readonly speeds: ReadonlyArray<SpeedMode>;
  readonly speed: SpeedMode;
  readonly pick: (value: SpeedMode) => void;
}) {
  return (
    <>
      {speeds.map((mode) =>
        mode === "standard" ? null : (
          <DropdownMenuCheckboxItem
            key={mode}
            checked={speed === mode}
            onCheckedChange={(on: boolean) => pick(on ? mode : "standard")}
          >
            <span className="flex-1">{mode === "fast" ? "Fast" : "Ultrafast"}</span>
            <span className="text-meta text-muted-foreground">Uses more of the plan</span>
          </DropdownMenuCheckboxItem>
        ),
      )}
    </>
  );
}
