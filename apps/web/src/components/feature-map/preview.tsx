import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { useOnMendHost } from "#/components/workspace/views/use-workspace-services";
import type { ServiceViewDto, WorktreePreviewsDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { useTRPC, useTRPCClient } from "#/lib/trpc";
import { readPreviews, serviceOpen, workspaceServices } from "#/lib/workspace-services";

export type RunCheck = (service?: string) => void;

function targets(
  previews: WorktreePreviewsDto,
  views: readonly ServiceViewDto[],
  sessions: readonly ProjectSessionRow[],
  row: ProjectSessionRow,
  local: boolean,
) {
  const services = workspaceServices(
    views,
    new Set(sessions.filter((s) => s.worktreeId === row.worktreeId).map((s) => s.id)),
  );
  const read = readPreviews({ data: previews, isError: false }, row.id, services, []);
  const links = new Map<string, string>();
  for (const entry of previews.previews)
    if (entry.open) links.set(entry.preview.serviceName, entry.open);
  for (const service of services) {
    const open = serviceOpen(service, read, local);
    if (open._tag === "Open") links.set(service.name, open.href);
  }
  return links;
}

function Open({ href, name }: { href: string; name?: string }) {
  return (
    <a
      className={buttonVariants({ variant: "outline" })}
      href={href}
      target="_blank"
      rel="noreferrer"
    >
      Open live preview{name && " · " + name}
      <ArrowUpRightIcon />
    </a>
  );
}

export function ProjectPreview({
  project,
  branch,
  rows,
  sessions,
  editable,
}: {
  project: string;
  branch: string;
  rows: readonly ProjectSessionRow[];
  sessions: readonly ProjectSessionRow[];
  editable: boolean;
}) {
  const [picked, pick] = useState("");
  const row = rows.find((r) => r.worktreeId === picked) ?? rows[0];
  const trpc = useTRPC();
  const result = useQuery(
    trpc.previews.project.queryOptions({ id: project }, { refetchInterval: 15000 }),
  );
  const start = useMutation(
    trpc.previews.start.mutationOptions({
      onSuccess: (view) => {
        if (view.open) window.open(view.open, "_blank", "noopener,noreferrer");
        void result.refetch();
      },
      onError: () => void result.refetch(),
    }),
  );
  if (result.isPending) return <p>Checking project preview…</p>;
  if (result.isError)
    return (
      <Button variant="outline" onClick={() => void result.refetch()}>
        Retry project preview
      </Button>
    );
  const preview = result.data;
  if (!preview.configured || preview.fixed?.targetMode === "worktree")
    return row ? (
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium">Change preview</h4>
          {rows.length === 1 ? (
            <span className="text-meta text-muted-foreground">{row.worktree}</span>
          ) : (
            <NativeSelect
              value={row.worktreeId}
              aria-label="Preview worktree"
              onChange={(event) => pick(event.target.value)}
            >
              {rows.map((r) => (
                <option key={r.worktreeId} value={r.worktreeId}>
                  {r.worktree}
                </option>
              ))}
            </NativeSelect>
          )}
        </div>
        <PreviewActions
          key={row.worktreeId}
          row={row}
          sessions={sessions}
          check={undefined}
          canConfigure={editable}
          running={false}
          retry={false}
          report={undefined}
        >
          <ArrowUpRightIcon className="size-6 text-muted-foreground" />
        </PreviewActions>
      </div>
    ) : null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {preview.open ? (
        <Open href={preview.open} name={branch} />
      ) : (
        preview.canManage && (
          <Button
            variant="outline"
            disabled={start.isPending}
            onClick={() => start.mutate({ id: project })}
          >
            {start.isPending ? "Starting…" : "Start project preview"}
          </Button>
        )
      )}
      {start.isError && <p role="alert">{start.error.message}</p>}
    </div>
  );
}

export function PreviewActions({
  children,
  row,
  sessions,
  check,
  running,
  canConfigure = !!check,
  retry,
  report,
  interactiveMedia = false,
}: {
  children: ReactNode;
  row: ProjectSessionRow;
  sessions: readonly ProjectSessionRow[];
  check: RunCheck | undefined;
  running: boolean;
  canConfigure?: boolean;
  retry: boolean;
  report: (() => void) | undefined;
  interactiveMedia?: boolean;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const local = useOnMendHost();
  const previews = useQuery(
    trpc.worktrees.previews.queryOptions({ id: row.worktreeId }, { refetchInterval: 15000 }),
  );
  const list = useQuery(trpc.services.list.queryOptions({ all: true }, { refetchInterval: 15000 }));
  const [intent, request] = useState<"check" | "open" | null>(null);
  const [editing, configure] = useState(false);
  const [name, pick] = useState("");
  const [port, enterPort] = useState("");
  const [command, enterCommand] = useState("");

  const popup = useRef<Window | null>(null);
  const recipes = useQuery(
    trpc.sessions.recipes.queryOptions({ id: row.id }, { enabled: !!intent, retry: false }),
  );
  const options =
    recipes.isPending || recipes.isError
      ? []
      : recipes.data.filter((r) => r.source === "file" && !r.shadowedBy && r.browserScheme);
  const declared =
    previews.isPending || previews.isError
      ? []
      : previews.data.previews.map((p) => p.preview.serviceName);
  const names = [...new Set([...declared, ...options.map((r) => r.name)])];
  const service = name.trim() || names[0] || "";
  const custom = editing && (!names.includes(service) || !!port || !!command.trim());
  const links =
    previews.isPending || previews.isError
      ? new Map<string, string>()
      : targets(
          previews.data,
          list.isPending || list.isError ? [] : list.data,
          sessions,
          row,
          local,
        );
  const start = useMutation({
    mutationFn: async () => {
      const existing = links.get(service);
      if (existing && !custom) return existing;
      if (custom) {
        const params = {
          id: row.id,
          name: service,
          port: Number(port),
          protocol: "tcp" as const,
          browserScheme: "http" as const,
        };
        if (command.trim())
          await client.sessions.runService.mutate({
            ...params,
            argv: ["sh", "-c", command.trim()],
          });
        else await client.sessions.addService.mutate(params);
      } else if (declared.includes(service)) {
        await client.previews.startServerPreview.mutate({
          worktreeId: row.worktreeId,
          serviceName: service,
        });
      } else await client.sessions.runServiceRecipe.mutate({ id: row.id, name: service });
      for (let attempt = 0; attempt < 30; attempt++) {
        const [read, services] = await Promise.all([previews.refetch(), list.refetch()]);
        if (read.isSuccess) {
          const href = targets(
            read.data,
            services.isSuccess ? services.data : [],
            sessions,
            row,
            local,
          ).get(service);
          if (href) return href;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error(
        "The service has no reachable browser address yet. Check the port and preview settings, then retry.",
      );
    },
  });
  function begin() {
    if (intent === "open") {
      popup.current = window.open("about:blank", "_blank");
      if (popup.current) popup.current.opener = null;
    }
    start.mutate(undefined, {
      onSuccess: (href) => {
        request(null);
        configure(false);
        if (intent === "check") check?.(service);
        else if (popup.current && !popup.current.closed) popup.current.location.replace(href);

        popup.current = null;
      },
      onError: () => {
        popup.current?.close();
        popup.current = null;
      },
    });
  }
  function cancel() {
    if (start.isPending) return;
    if (editing && (name || port || command) && !window.confirm("Discard your preview edits?"))
      return;
    start.reset();
    if (editing) {
      configure(false);
      pick("");
      enterCommand("");
      enterPort("");
    } else request(null);
  }
  const previewControls = previews.isPending ? (
    <span className="self-center text-meta text-muted-foreground">Checking preview…</span>
  ) : previews.isError ? (
    <Button variant="outline" onClick={() => void previews.refetch()}>
      Retry preview
    </Button>
  ) : links.size ? (
    [...links].map(([label, href]) => (
      <Open key={label} href={href} name={links.size > 1 ? label : ""} />
    ))
  ) : (
    canConfigure && (
      <Button variant="outline" onClick={() => request("open")}>
        Open live preview
      </Button>
    )
  );
  return (
    <>
      {interactiveMedia ? (
        <div className="min-w-0">{children}</div>
      ) : (
        <div className="relative grid min-h-36 place-items-center overflow-hidden rounded-lg border bg-muted/40">
          {children}
          <div className="absolute right-2 bottom-2 flex flex-wrap justify-end gap-1">
            {previewControls}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {report && (
          <Button variant="outline" onClick={report}>
            Check report
          </Button>
        )}
        {interactiveMedia && previewControls}
        {check && (
          <Button
            className="ml-auto"
            variant="outline"
            disabled={running || previews.isPending || start.isPending}
            onClick={() => {
              const active = links.keys().next().value;
              if (active) check(active);
              else request("check");
            }}
          >
            {running ? "Check in progress" : retry ? "Retry live check" : "Run live check"}
          </Button>
        )}
      </div>
      {intent && (
        <Overlay
          fullHeightOnPhone
          open
          showCloseButton={false}
          title={editing ? "Configure preview" : "Preview unavailable"}
          description={row.worktree}
          size="md"
          onOpenChange={cancel}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={start.isPending} onClick={cancel}>
                Cancel
              </Button>
              {intent === "check" && !editing && !names.length && !recipes.isPending && (
                <Button
                  variant="outline"
                  disabled={start.isPending}
                  onClick={() => {
                    request(null);
                    check?.();
                  }}
                >
                  Check without preview
                </Button>
              )}
              {!editing && (
                <Button
                  variant="outline"
                  disabled={start.isPending}
                  onClick={() => {
                    start.reset();
                    configure(true);
                  }}
                >
                  Configure preview
                </Button>
              )}
              {(editing || names.length > 0) && (
                <Button
                  disabled={
                    start.isPending ||
                    !service ||
                    (custom &&
                      (!name.trim() ||
                        !Number.isInteger(Number(port)) ||
                        Number(port) < 1 ||
                        Number(port) > 65535))
                  }
                  onClick={begin}
                >
                  {start.isPending
                    ? "Starting…"
                    : !editing
                      ? "Start service"
                      : intent === "open"
                        ? "Save and open preview"
                        : "Save and run check"}
                </Button>
              )}
            </div>
          }
        >
          <div className="grid gap-3">
            <p>
              {intent === "open" ? "Open the preview" : "Run the check"} when the service is
              reachable.
            </p>
            {recipes.isPending
              ? "Reading services…"
              : recipes.isError && (
                  <Button variant="outline" onClick={() => void recipes.refetch()}>
                    Retry service list
                  </Button>
                )}
            {editing ? (
              <>
                <label htmlFor="preview-service">
                  Service
                  <Input
                    id="preview-service"
                    list="map-services"
                    value={name}
                    placeholder={names[0] ?? "web"}
                    onChange={(e) => pick(e.target.value)}
                  />
                </label>
                <datalist id="map-services">
                  {names.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </datalist>
                {editing && (
                  <>
                    <label htmlFor="preview-port">
                      HTTP port
                      <Input
                        id="preview-port"
                        type="number"
                        min={1}
                        max={65535}
                        value={port}
                        onChange={(e) => enterPort(e.target.value)}
                      />
                    </label>
                    <label htmlFor="preview-command">
                      Start command
                      <Input
                        id="preview-command"
                        value={command}
                        onChange={(e) => enterCommand(e.target.value)}
                        placeholder="Leave empty to use a running service"
                      />
                    </label>
                    <p className="text-meta text-muted-foreground">
                      Mend saves the service on this session. A command runs in the selected
                      worktree.
                    </p>
                  </>
                )}
              </>
            ) : names.length > 0 ? (
              <NativeSelect
                aria-label="Service"
                value={service}
                onChange={(e) => pick(e.target.value)}
              >
                {names.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </NativeSelect>
            ) : (
              <p>No browser service is configured.</p>
            )}
            {start.isError && (
              <p role="alert" className="text-destructive">
                {start.error.message}
              </p>
            )}
          </div>
        </Overlay>
      )}
    </>
  );
}
