import {
  isHardwarePlacementTarget,
  type ComputeNode,
  type ComputeNodeRuntime,
  type ComputeNodeScope,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { CopyField } from "@mend/ui/components/copy-field";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Switch } from "@mend/ui/components/ui/switch";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon, UsersIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";

import {
  activeComputeNodes,
  browserComputeDeviceId,
  type BrowserLocalNodeChoice,
  cloudPoolSummary,
  nodeResourcesLabel,
  nodeRuntimesLabel,
  nodeScopeLabel,
  nodeStatusLabel,
  pairNodeCommand,
  placementTargetLabel,
  readBrowserLocalNodeChoice,
  resolveLocalNodeId,
  samePlacementTarget,
  writeBrowserLocalNodeChoice,
} from "#/lib/compute-placement";
import { lastUsed, shortDay } from "#/lib/devices";
import { requestFailure } from "#/lib/git-access";
import { useOrigin } from "#/lib/origin";
import { usePhone } from "#/lib/phone";
import { signedInOptions } from "#/lib/sign-in";
import { useTRPC } from "#/lib/trpc";
import { useSecond } from "#/lib/use-second";

import { Overlay } from "../projects/overlay.tsx";
import { SettingRow, SettingSection } from "./setting-row.tsx";
import { SettingsPage } from "./settings-page.tsx";

const CONTROL = "max-lg:h-11 max-lg:text-base";
const SERVER_VALUE = "__server__";
const CLOUD_VALUE = "__cloud__";
const LOCAL_VALUE = "__local__";
const ACCOUNT_DEFAULT_VALUE = "__account__";
const LOCAL_AUTO_VALUE = "__auto__";
const LOCAL_NONE_VALUE = "__none__";

const scopeOptionClass = (active: boolean, disabled?: boolean) =>
  cn(
    "flex w-full items-start gap-3 rounded-lg border px-3.5 py-3 text-left transition-colors",
    active ? "border-foreground bg-muted/60" : "border-border hover:bg-muted/40",
    disabled === true ? "cursor-not-allowed opacity-60 hover:bg-transparent" : "cursor-pointer",
  );

/**
 * Settings -> Account -> Compute: add your machines to your own Mend cloud (`mend node`), see live
 * free resources, bind this browser to its local computer, and choose Local vs. Mend cloud defaults.
 */
export function ComputePage() {
  const trpc = useTRPC();
  const phone = usePhone();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [localNodeChoice, setLocalNodeChoice] = useState<BrowserLocalNodeChoice>(null);

  useEffect(() => {
    setDeviceId(browserComputeDeviceId());
    setLocalNodeChoice(readBrowserLocalNodeChoice());
  }, []);

  const orgRead = useQuery(signedInOptions(trpc));
  const nodesRead = useQuery(
    trpc.nodes.list.queryOptions(undefined, { refetchInterval: 15_000, retry: false }),
  );
  const placementRead = useQuery(
    trpc.nodes.getPlacement.queryOptions(deviceId === null ? {} : { deviceId }, { retry: false }),
  );

  const nodes = nodesRead.isPending || nodesRead.isError ? [] : nodesRead.data;
  const viewer = orgRead.isPending || orgRead.isError ? null : orgRead.data;
  const canPairTeam = viewer?.role === "owner";
  const orgName = viewer?.organization.name ?? "your organization";
  const resolvedLocalNodeId = resolveLocalNodeId(localNodeChoice, nodes);

  const updateLocalNodeChoice = (next: BrowserLocalNodeChoice) => {
    writeBrowserLocalNodeChoice(next);
    setLocalNodeChoice(next);
    toast.add({ description: "Updated this computer for this browser.", priority: "low" });
  };

  return (
    <SettingsPage
      page="a-compute"
      intro="Add any of your machines to your own Mend cloud. Local sessions run on the computer in front of you; cloud sessions automatically pick whichever machine has the most free resources."
    >
      <PairedComputersSection
        phone={phone}
        nodes={nodes}
        canPairTeam={canPairTeam}
        orgName={orgName}
        isPending={nodesRead.isPending}
        error={nodesRead.isError ? nodesRead.error : null}
        onRetry={() => void nodesRead.refetch()}
        deviceId={deviceId}
      />
      <DefaultPlacementSection
        phone={phone}
        nodes={nodes}
        deviceId={deviceId}
        localNodeChoice={localNodeChoice}
        resolvedLocalNodeId={resolvedLocalNodeId}
        onLocalNodeChoice={updateLocalNodeChoice}
        placement={placementRead.isPending || placementRead.isError ? null : placementRead.data}
        isPending={placementRead.isPending}
        error={placementRead.isError ? placementRead.error : null}
        onRetry={() => void placementRead.refetch()}
      />
    </SettingsPage>
  );
}

function ListHead({
  heads,
}: {
  readonly heads: ReadonlyArray<{ readonly label: string; readonly width?: string }>;
}) {
  const [first, ...rest] = heads;
  return (
    <div
      aria-hidden
      className="flex items-center gap-3 border-b border-border py-2 text-row text-muted-foreground max-lg:hidden"
    >
      <span className="w-4" />
      <span className="flex-1">{first?.label}</span>
      {rest.map((head) => (
        <span key={head.label} className={`${head.width ?? "w-36"} flex-none`}>
          {head.label}
        </span>
      ))}
      <span className="w-24 flex-none" />
    </div>
  );
}

function ListRow({
  icon,
  name,
  sub,
  cells,
  action,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  readonly sub: ReactNode;
  readonly cells: ReadonlyArray<{
    readonly key: string;
    readonly node: ReactNode;
    readonly width?: string;
  }>;
  readonly action: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 border-b border-border py-3 max-lg:px-4 [&_svg]:size-4 [&_svg]:shrink-0">
      <span aria-hidden className="text-muted-foreground max-lg:hidden">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{name}</p>
        <div className="truncate text-row text-muted-foreground">{sub}</div>
      </div>
      {cells.map((cell) => (
        <div
          key={cell.key}
          className={`${cell.width ?? "w-36"} flex-none truncate text-row max-lg:hidden`}
        >
          {cell.node}
        </div>
      ))}
      <div className="flex w-24 flex-none justify-end max-lg:w-auto">{action}</div>
    </li>
  );
}

function PairedComputersSection({
  phone,
  nodes,
  canPairTeam,
  orgName,
  isPending,
  error,
  onRetry,
  deviceId,
}: {
  readonly phone: boolean;
  readonly nodes: ReadonlyArray<ComputeNode>;
  readonly canPairTeam: boolean;
  readonly orgName: string;
  readonly isPending: boolean;
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly deviceId: string | null;
}) {
  const now = useSecond();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [revoking, setRevoking] = useState<ComputeNode | null>(null);
  const activeCount = activeComputeNodes(nodes).length;

  return (
    <SettingSection
      title="Your Mend cloud machines"
      count={nodes.length === 0 ? undefined : activeCount}
      description={
        <>
          Add personal machines for your own sessions or team machines shared with {orgName}.
          Connect one by running <code className="font-mono text-meta">mend node pair</code> and{" "}
          <code className="font-mono text-meta">mend node up</code> on it.
        </>
      }
      action={
        nodes.length === 0 ? undefined : (
          <Button variant="outline" size="sm" onClick={() => setPairingOpen(true)}>
            Pair computer…
          </Button>
        )
      }
    >
      {isPending ? (
        <p
          role="status"
          className="border-b border-border py-3 text-row text-muted-foreground max-lg:px-4"
        >
          Reading paired computers…
        </p>
      ) : error !== null ? (
        <div className="border-b border-border py-3 max-lg:px-4">
          <InlineAlert
            title="Mend couldn't read your paired computers."
            actions={
              <Button variant="outline" size="sm" onClick={onRetry}>
                Try again
              </Button>
            }
          >
            {requestFailure(error)}
          </InlineAlert>
        </div>
      ) : nodes.length === 0 ? (
        <div className="flex flex-col items-center gap-1.5 border-b border-border px-4 py-12 text-center [&_svg]:size-5">
          <LaptopIcon aria-hidden className="text-muted-foreground" />
          <p className="font-semibold">No paired computers yet</p>
          <p className="max-w-sm text-row text-pretty text-muted-foreground">
            Add any of your machines to your own Mend cloud to run local sessions on your desktop or
            spread cloud sessions across extra machines.
          </p>
          <Button className={`mt-2 ${CONTROL}`} onClick={() => setPairingOpen(true)}>
            Pair computer…
          </Button>
        </div>
      ) : (
        <>
          <ListHead
            heads={[
              { label: "Computer" },
              { label: "Scope · Status", width: "w-32" },
              { label: "Resources", width: "w-52" },
              { label: "Last seen", width: "w-24" },
            ]}
          />
          <ul aria-label="Paired computers">
            {nodes.map((node) => {
              const scope = nodeScopeLabel(node.scope);
              const status = nodeStatusLabel(node.status, node.capabilities?.draining);
              const resources = nodeResourcesLabel(node);
              const runtimes = nodeRuntimesLabel(node);
              const seen = lastUsed(
                node.lastSeenAt === null ? null : node.lastSeenAt.toISOString(),
                now,
                "Never connected",
              );
              const archLine =
                node.capabilities === null
                  ? `Added ${shortDay(node.createdAt.toISOString(), now)}`
                  : `${node.capabilities.os}/${node.capabilities.arch} · ${node.capabilities.cpuCount} CPU · ${runtimes}`;
              const canRevoke =
                node.revokedAt === null &&
                node.status !== "revoked" &&
                (node.scope === "personal" || canPairTeam);
              return (
                <ListRow
                  key={node.id}
                  icon={node.scope === "organization" ? <UsersIcon /> : <LaptopIcon />}
                  name={node.name}
                  sub={
                    phone ? (
                      <span>
                        {scope} · {status}
                        {resources !== "—" ? ` · ${resources}` : ""} · {seen}
                      </span>
                    ) : (
                      <span className="font-mono text-meta">{archLine}</span>
                    )
                  }
                  cells={[
                    {
                      key: "status",
                      width: "w-32",
                      node: (
                        <span className="text-muted-foreground">
                          {scope} · {status}
                        </span>
                      ),
                    },
                    {
                      key: "resources",
                      width: "w-52",
                      node: <span className="font-mono text-meta">{resources}</span>,
                    },
                    {
                      key: "seen",
                      width: "w-24",
                      node: <span className="text-muted-foreground">{seen}</span>,
                    },
                  ]}
                  action={
                    node.revokedAt !== null || node.status === "revoked" ? (
                      <span className="text-row text-muted-foreground">Revoked</span>
                    ) : canRevoke ? (
                      <Button
                        variant="outline"
                        size={phone ? "touch" : "sm"}
                        aria-label={`Revoke ${node.name}`}
                        onClick={() => setRevoking(node)}
                      >
                        Revoke…
                      </Button>
                    ) : (
                      <span className="text-row text-muted-foreground">Team</span>
                    )
                  }
                />
              );
            })}
          </ul>
          {phone ? (
            <div className="px-4 py-3">
              <Button
                variant="outline"
                size="touch"
                className="w-full"
                onClick={() => setPairingOpen(true)}
              >
                Pair computer…
              </Button>
            </div>
          ) : null}
        </>
      )}
      {pairingOpen ? (
        <PairComputerDialog
          canPairTeam={canPairTeam}
          orgName={orgName}
          onClose={() => setPairingOpen(false)}
        />
      ) : null}
      {revoking === null ? null : (
        <RevokeComputerDialog
          node={revoking}
          deviceId={deviceId}
          onClose={() => setRevoking(null)}
        />
      )}
    </SettingSection>
  );
}

function PairComputerDialog({
  canPairTeam,
  orgName,
  onClose,
}: {
  readonly canPairTeam: boolean;
  readonly orgName: string;
  readonly onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const origin = useOrigin();
  const phone = usePhone();
  const now = useSecond();
  const formId = useId();
  const nameId = useId();
  const personalScopeId = useId();
  const teamScopeId = useId();
  const [name, setName] = useState("");
  // Explicit scope choice with NO default — the user must pick Personal or Team.
  const [scope, setScope] = useState<ComputeNodeScope | null>(null);
  const [pairing, setPairing] = useState<{
    readonly name: string;
    readonly scope: ComputeNodeScope;
    readonly code: string;
    readonly expiresAt: Date | string;
  } | null>(null);

  const create = useMutation(
    trpc.nodes.createPairing.mutationOptions({
      // Pairing code is a single-use secret: drop it from the cache once the dialog closes.
      gcTime: 0,
      onSuccess: (created) => {
        setPairing(created);
        return queryClient.invalidateQueries(trpc.nodes.list.queryFilter());
      },
    }),
  );

  const trimmed = name.trim();
  const expiresAt = pairing === null ? null : new Date(pairing.expiresAt);
  const remainingMs = expiresAt === null ? 0 : expiresAt.getTime() - now.getTime();
  const expired = expiresAt !== null && remainingMs <= 0;
  const minutesLeft = Math.max(1, Math.ceil(remainingMs / 60_000));

  const close = () => {
    setPairing(null);
    create.reset();
    onClose();
  };

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !create.isPending) close();
      }}
      size="md"
      title={pairing === null ? "Pair a computer" : `Pair ${pairing.name}`}
      description={
        pairing === null
          ? "Add a computer to your own Mend cloud. Choose whether it belongs only to you or to your whole organization."
          : "Run this command on that computer, then run mend node up. This code works once and won't be shown again after you close this."
      }
      footer={
        pairing === null ? (
          <>
            <Button
              variant="outline"
              className={CONTROL}
              disabled={create.isPending}
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              className={CONTROL}
              disabled={create.isPending || trimmed === "" || scope === null}
            >
              {create.isPending ? "Creating…" : "Create pairing code"}
            </Button>
          </>
        ) : expired ? (
          <>
            <Button
              variant="outline"
              className={CONTROL}
              disabled={create.isPending}
              onClick={close}
            >
              Close
            </Button>
            <Button
              className={CONTROL}
              disabled={create.isPending}
              onClick={() => create.mutate({ name: pairing.name, scope: pairing.scope })}
            >
              {create.isPending ? "Creating…" : "Create new code"}
            </Button>
          </>
        ) : (
          <Button className={CONTROL} onClick={close}>
            Done
          </Button>
        )
      }
    >
      {pairing === null ? (
        <form
          id={formId}
          noValidate
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed !== "" && scope !== null) {
              create.mutate({ name: trimmed, scope });
            }
          }}
        >
          <div>
            <label htmlFor={nameId} className="mb-2 block font-medium">
              Computer name
            </label>
            <Input
              id={nameId}
              value={name}
              maxLength={80}
              placeholder="MacBook Pro"
              autoFocus
              aria-describedby={`${nameId}-help`}
              className="h-9 max-lg:h-11 max-lg:text-base"
              onChange={(event) => setName(event.target.value)}
            />
            <p id={`${nameId}-help`} className="mt-1.5 text-row text-muted-foreground">
              Shown in your session header and compute picker.
            </p>
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-1 font-medium">Who can run sessions on this computer?</legend>
            <label
              htmlFor={personalScopeId}
              aria-label="Personal"
              className={scopeOptionClass(scope === "personal")}
            >
              <input
                id={personalScopeId}
                type="radio"
                name="node-scope"
                value="personal"
                checked={scope === "personal"}
                onChange={() => setScope("personal")}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block font-medium">Personal</span>
                <span className="block text-row text-muted-foreground">
                  Only your own sessions (local or Mend cloud) can run on this computer.
                </span>
              </span>
            </label>
            <label
              htmlFor={teamScopeId}
              aria-label={`Team (${orgName})`}
              className={scopeOptionClass(scope === "organization", !canPairTeam)}
            >
              <input
                id={teamScopeId}
                type="radio"
                name="node-scope"
                value="organization"
                checked={scope === "organization"}
                disabled={!canPairTeam}
                onChange={() => setScope("organization")}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block font-medium">Team ({orgName})</span>
                <span className="block text-row text-muted-foreground">
                  {canPairTeam
                    ? `Shared with everyone in ${orgName} for Mend cloud sessions.`
                    : "Only organization owners can pair team computers."}
                </span>
              </span>
            </label>
            {scope === null ? (
              <p className="text-meta text-muted-foreground">
                Choose Personal or Team to continue.
              </p>
            ) : null}
          </fieldset>
          {create.isError ? (
            <InlineAlert title="Mend didn't create a pairing code.">
              {requestFailure(create.error)}
            </InlineAlert>
          ) : null}
        </form>
      ) : expired ? (
        <div className="grid gap-3">
          <InlineAlert title="This pairing code has expired.">
            Create a new one-time code to pair {pairing.name}.
          </InlineAlert>
          {create.isError ? (
            <InlineAlert title="Mend didn't create a pairing code.">
              {requestFailure(create.error)}
            </InlineAlert>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-3">
          <p className="text-row text-muted-foreground">
            Scope:{" "}
            <span className="font-medium text-foreground">{nodeScopeLabel(pairing.scope)}</span>
          </p>
          <div>
            <p className="mb-1.5 font-medium">Command</p>
            <CopyField
              value={pairNodeCommand(origin, pairing.code)}
              label="Copy pairing command"
              size={phone ? "touch" : "default"}
            />
          </div>
          <div>
            <p className="mb-1.5 font-medium">One-time code</p>
            <CopyField
              value={pairing.code}
              label="Copy pairing code"
              size={phone ? "touch" : "default"}
            />
          </div>
          <p className="text-row text-muted-foreground">
            Expires in {minutesLeft} {minutesLeft === 1 ? "minute" : "minutes"}. After pairing, run{" "}
            <code className="font-mono text-meta">mend node up</code> to bring {pairing.name}{" "}
            online.
          </p>
        </div>
      )}
    </Overlay>
  );
}

function RevokeComputerDialog({
  node,
  deviceId,
  onClose,
}: {
  readonly node: ComputeNode;
  readonly deviceId: string | null;
  readonly onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const revoke = useMutation(
    trpc.nodes.revoke.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries(trpc.nodes.list.queryFilter()),
          queryClient.invalidateQueries(
            trpc.nodes.getPlacement.queryFilter(deviceId === null ? {} : { deviceId }),
          ),
        ]);
        toast.add({ description: `Revoked ${node.name}.`, priority: "low" });
        onClose();
      },
    }),
  );

  return (
    <Overlay
      open
      onOpenChange={(next) => {
        if (!next && !revoke.isPending) onClose();
      }}
      size="sm"
      title={`Revoke ${node.name}?`}
      description="Active daemon connections close straight away and new sessions can't start on this computer. Pair it again with a new code to reconnect."
      footer={
        <>
          <Button
            variant="outline"
            className={CONTROL}
            disabled={revoke.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className={CONTROL}
            disabled={revoke.isPending}
            onClick={() => revoke.mutate({ nodeId: node.id })}
          >
            {revoke.isPending ? "Revoking…" : "Revoke computer"}
          </Button>
        </>
      }
    >
      {revoke.isError ? (
        <InlineAlert title="Mend didn't revoke it.">{requestFailure(revoke.error)}</InlineAlert>
      ) : null}
    </Overlay>
  );
}

function targetFromDeviceSelect(
  selectedValue: string,
  runtime: ComputeNodeRuntime | "auto",
  fallbackToServer: boolean,
): ComputePlacementTarget {
  if (selectedValue === SERVER_VALUE) return { kind: "server" };
  if (selectedValue === CLOUD_VALUE) {
    return {
      kind: "cloud",
      ...(runtime === "auto" ? {} : { runtime }),
    };
  }
  if (selectedValue === LOCAL_VALUE) {
    return {
      kind: "local",
      ...(runtime === "auto" ? {} : { runtime }),
      fallbackToServer,
    };
  }
  return {
    kind: "node",
    nodeId: selectedValue,
    ...(runtime === "auto" ? {} : { runtime }),
    fallbackToServer,
  };
}

function DefaultPlacementSection({
  phone,
  nodes,
  deviceId,
  localNodeChoice,
  resolvedLocalNodeId,
  onLocalNodeChoice,
  placement,
  isPending,
  error,
  onRetry,
}: {
  readonly phone: boolean;
  readonly nodes: ReadonlyArray<ComputeNode>;
  readonly deviceId: string | null;
  readonly localNodeChoice: BrowserLocalNodeChoice;
  readonly resolvedLocalNodeId: string | null;
  readonly onLocalNodeChoice: (next: BrowserLocalNodeChoice) => void;
  readonly placement: {
    readonly account: { readonly target: ComputePlacementTarget } | null;
    readonly device: { readonly target: ComputePlacementTarget } | null;
    readonly effective: { readonly target: ComputePlacementTarget } | null;
  } | null;
  readonly isPending: boolean;
  readonly error: unknown;
  readonly onRetry: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const active = activeComputeNodes(nodes);
  const personalActive = active.filter((node) => node.scope === "personal");

  const savedAccount: ComputePlacementTarget = placement?.account?.target ?? { kind: "cloud" };
  const savedDevice: ComputePlacementTarget | null = placement?.device?.target ?? null;

  const [accountDraft, setAccountDraft] = useState<ComputePlacementTarget | null>(null);
  const [deviceDraft, setDeviceDraft] = useState<{
    readonly target: ComputePlacementTarget | null;
  } | null>(null);

  const currentAccount = accountDraft ?? savedAccount;
  const currentDevice = deviceDraft === null ? savedDevice : deviceDraft.target;

  const localByDefault = isHardwarePlacementTarget(currentAccount);
  const accountRuntime: ComputeNodeRuntime | "auto" =
    (isHardwarePlacementTarget(currentAccount) || currentAccount.kind === "cloud") &&
    currentAccount.runtime !== undefined
      ? currentAccount.runtime
      : "auto";
  const accountFallback =
    currentAccount.kind === "local"
      ? (currentAccount.fallbackToServer ?? false)
      : currentAccount.kind === "node"
        ? (currentAccount.fallbackToServer ?? true)
        : false;

  const deviceTarget =
    currentDevice === null
      ? ACCOUNT_DEFAULT_VALUE
      : currentDevice.kind === "server"
        ? SERVER_VALUE
        : currentDevice.kind === "cloud"
          ? CLOUD_VALUE
          : currentDevice.kind === "local"
            ? LOCAL_VALUE
            : currentDevice.nodeId;
  const deviceFallback =
    currentDevice !== null && currentDevice.kind === "local"
      ? (currentDevice.fallbackToServer ?? false)
      : currentDevice !== null && currentDevice.kind === "node"
        ? (currentDevice.fallbackToServer ?? true)
        : false;

  const placementFilter = trpc.nodes.getPlacement.queryFilter(
    deviceId === null ? {} : { deviceId },
  );

  const saveAccount = useMutation(
    trpc.nodes.setPlacement.mutationOptions({
      onSuccess: async () => {
        setAccountDraft(null);
        await queryClient.invalidateQueries(placementFilter);
        toast.add({ description: "Saved account compute default.", priority: "low" });
      },
    }),
  );

  const saveDevice = useMutation(
    trpc.nodes.setPlacement.mutationOptions({
      onSuccess: async () => {
        setDeviceDraft(null);
        await queryClient.invalidateQueries(placementFilter);
        toast.add({ description: "Saved compute override for this browser.", priority: "low" });
      },
    }),
  );

  const clearDevice = useMutation(
    trpc.nodes.clearPlacement.mutationOptions({
      onSuccess: async () => {
        setDeviceDraft(null);
        await queryClient.invalidateQueries(placementFilter);
        toast.add({ description: "Cleared compute override for this browser.", priority: "low" });
      },
    }),
  );

  const nextAccount = currentAccount;
  const accountDirty = !samePlacementTarget(nextAccount, savedAccount);

  const nextDevice = currentDevice;
  const deviceDirty = !samePlacementTarget(nextDevice, savedDevice);

  const localMachineSelectId = useId();
  const runtimeSelectId = useId();
  const deviceSelectId = useId();

  const localSelectValue =
    localNodeChoice === null
      ? LOCAL_AUTO_VALUE
      : localNodeChoice.kind === "none"
        ? LOCAL_NONE_VALUE
        : localNodeChoice.nodeId;
  const advertisedRuntimes = [...new Set(active.flatMap((n) => n.capabilities?.runtimes ?? []))];
  const cloudSummary = cloudPoolSummary(nodes, resolvedLocalNodeId);

  return (
    <SettingSection
      title="Local and Mend cloud defaults"
      description="Local sessions always run strictly on this computer. Mend cloud sessions automatically pick whichever extra machine has the most free resources."
    >
      {isPending ? (
        <p
          role="status"
          className="border-b border-border py-3 text-row text-muted-foreground max-lg:px-4"
        >
          Reading compute defaults…
        </p>
      ) : error !== null ? (
        <div className="border-b border-border py-3 max-lg:px-4">
          <InlineAlert
            title="Mend couldn't read your compute defaults."
            actions={
              <Button variant="outline" size="sm" onClick={onRetry}>
                Try again
              </Button>
            }
          >
            {requestFailure(error)}
          </InlineAlert>
        </div>
      ) : (
        <>
          <SettingRow
            label="This computer"
            labelFor={localMachineSelectId}
            layout="stack"
            description="Which paired personal computer this browser is sitting on. Local sessions run only on it; Mend cloud spreads across your other machines."
            control={
              <NativeSelect
                id={localMachineSelectId}
                value={localSelectValue}
                className={`min-w-52 max-lg:w-full ${CONTROL}`}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val === LOCAL_AUTO_VALUE) onLocalNodeChoice(null);
                  else if (val === LOCAL_NONE_VALUE) onLocalNodeChoice({ kind: "none" });
                  else onLocalNodeChoice({ kind: "node", nodeId: val });
                }}
              >
                <NativeSelectOption value={LOCAL_AUTO_VALUE}>
                  {personalActive.length === 1
                    ? `Auto (${personalActive[0]?.name ?? "single personal computer"})`
                    : "Not set"}
                </NativeSelectOption>
                {personalActive.map((node) => (
                  <NativeSelectOption key={node.id} value={node.id}>
                    {node.name} (
                    {nodeStatusLabel(node.status, node.capabilities?.draining).toLowerCase()})
                  </NativeSelectOption>
                ))}
                <NativeSelectOption value={LOCAL_NONE_VALUE}>
                  None (phone or remote browser)
                </NativeSelectOption>
              </NativeSelect>
            }
          />
          <SettingRow
            label="Run sessions on my hardware by default"
            description="New sessions start locally on this computer. Choose Mend cloud in the composer whenever you want a cloud session."
            note={
              saveAccount.isError ? (
                <p role="alert" className="text-destructive">
                  Mend didn't save this. {requestFailure(saveAccount.error)}
                </p>
              ) : localByDefault && resolvedLocalNodeId === null ? (
                <p className="text-muted-foreground">
                  {personalActive.length === 0
                    ? "No personal computer paired yet. Pair one above, or choose Mend cloud per session in the composer."
                    : "Select which computer is This computer above so local sessions know where to run."}
                </p>
              ) : !localByDefault ? (
                <p className="text-muted-foreground">Mend cloud: {cloudSummary}.</p>
              ) : null
            }
            control={
              <Switch
                aria-label="Run sessions on my hardware by default"
                checked={localByDefault}
                disabled={saveAccount.isPending}
                onCheckedChange={(checked) => {
                  const target: ComputePlacementTarget = checked
                    ? { kind: "local", fallbackToServer: false }
                    : { kind: "cloud" };
                  setAccountDraft(target);
                  saveAccount.mutate({ target, deviceId: null });
                }}
              />
            }
          />
          {localByDefault ? (
            <>
              <SettingRow
                label="Runtime on paired computer"
                labelFor={runtimeSelectId}
                layout="stack"
                description="Leave on Auto to pick the computer's best available runtime."
                control={
                  <div className="flex items-center gap-2 max-lg:w-full max-lg:flex-col">
                    <NativeSelect
                      id={runtimeSelectId}
                      value={accountRuntime}
                      className={`min-w-40 max-lg:w-full ${CONTROL}`}
                      onChange={(event) => {
                        const val = event.target.value;
                        if (val === "auto" || val === "docker" || val === "host-vm") {
                          setAccountDraft({
                            kind: "local",
                            ...(val === "auto" ? {} : { runtime: val }),
                            fallbackToServer: accountFallback,
                          });
                        }
                      }}
                    >
                      <NativeSelectOption value="auto">Auto</NativeSelectOption>
                      <NativeSelectOption value="docker">Docker</NativeSelectOption>
                      {advertisedRuntimes.includes("host-vm") || accountRuntime === "host-vm" ? (
                        <NativeSelectOption value="host-vm">Host VM</NativeSelectOption>
                      ) : null}
                    </NativeSelect>
                    <Button
                      size={phone ? "touch" : "default"}
                      className="max-lg:w-full"
                      disabled={!accountDirty || saveAccount.isPending}
                      onClick={() => saveAccount.mutate({ target: nextAccount, deviceId: null })}
                    >
                      {saveAccount.isPending ? "Saving…" : "Save default"}
                    </Button>
                  </div>
                }
              />
              <SettingRow
                label="Fall back to server when offline"
                description="Start on the Mend server if this computer is offline. Keep this off to opt into cloud sessions explicitly."
                control={
                  <Switch
                    aria-label="Fall back to server when offline"
                    checked={accountFallback}
                    onCheckedChange={(checked) =>
                      setAccountDraft({
                        kind: "local",
                        ...(accountRuntime === "auto" ? {} : { runtime: accountRuntime }),
                        fallbackToServer: checked,
                      })
                    }
                  />
                }
              />
            </>
          ) : null}
          {deviceId !== null ? (
            <SettingRow
              label="This browser override"
              labelFor={deviceSelectId}
              layout="stack"
              description={
                savedDevice === null
                  ? `Following your account default (${placementTargetLabel(savedAccount, nodes, resolvedLocalNodeId)}).`
                  : `Overriding your account default in this browser (${placementTargetLabel(savedDevice, nodes, resolvedLocalNodeId)}).`
              }
              note={
                saveDevice.isError ? (
                  <p role="alert" className="text-destructive">
                    Mend didn't save this override. {requestFailure(saveDevice.error)}
                  </p>
                ) : clearDevice.isError ? (
                  <p role="alert" className="text-destructive">
                    Mend didn't clear this override. {requestFailure(clearDevice.error)}
                  </p>
                ) : null
              }
              control={
                <div className="flex items-center gap-2 max-lg:w-full max-lg:flex-col">
                  <NativeSelect
                    id={deviceSelectId}
                    value={deviceTarget}
                    className={`min-w-48 max-lg:w-full ${CONTROL}`}
                    onChange={(event) => {
                      const val = event.target.value;
                      setDeviceDraft({
                        target:
                          val === ACCOUNT_DEFAULT_VALUE
                            ? null
                            : targetFromDeviceSelect(val, "auto", deviceFallback),
                      });
                    }}
                  >
                    <NativeSelectOption value={ACCOUNT_DEFAULT_VALUE}>
                      Use account default
                    </NativeSelectOption>
                    <NativeSelectOption value={LOCAL_VALUE}>
                      Local (this computer)
                    </NativeSelectOption>
                    <NativeSelectOption value={CLOUD_VALUE}>
                      Mend cloud (most free resources)
                    </NativeSelectOption>
                    {active.map((node) => (
                      <NativeSelectOption key={node.id} value={node.id}>
                        {node.name} ({nodeScopeLabel(node.scope).toLowerCase()} ·{" "}
                        {nodeStatusLabel(node.status, node.capabilities?.draining).toLowerCase()})
                      </NativeSelectOption>
                    ))}
                    <NativeSelectOption value={SERVER_VALUE}>Mend server only</NativeSelectOption>
                  </NativeSelect>
                  <Button
                    variant="outline"
                    size={phone ? "touch" : "default"}
                    className="max-lg:w-full"
                    disabled={!deviceDirty || saveDevice.isPending || clearDevice.isPending}
                    onClick={() => {
                      if (nextDevice === null) {
                        clearDevice.mutate({ deviceId });
                      } else {
                        saveDevice.mutate({ target: nextDevice, deviceId });
                      }
                    }}
                  >
                    {saveDevice.isPending || clearDevice.isPending
                      ? "Saving…"
                      : nextDevice === null
                        ? "Clear override"
                        : "Save override"}
                  </Button>
                </div>
              }
            />
          ) : null}
          {deviceId !== null &&
          deviceTarget !== ACCOUNT_DEFAULT_VALUE &&
          deviceTarget !== SERVER_VALUE &&
          deviceTarget !== CLOUD_VALUE ? (
            <SettingRow
              label="Fall back to server for this browser"
              description="Start on the Mend server if this computer is offline when launching from this browser."
              control={
                <Switch
                  aria-label="Fall back to server for this browser"
                  checked={deviceFallback}
                  onCheckedChange={(checked) =>
                    setDeviceDraft({
                      target: targetFromDeviceSelect(deviceTarget, "auto", checked),
                    })
                  }
                />
              }
            />
          ) : null}
        </>
      )}
    </SettingSection>
  );
}
