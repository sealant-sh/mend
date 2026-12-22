import {
  isHardwarePlacementTarget,
  type ComputeNode,
  type ComputeNodeRuntime,
  type ComputePlacementTarget,
} from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { CopyField } from "@mend/ui/components/copy-field";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Switch } from "@mend/ui/components/ui/switch";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";

import {
  activeComputeNodes,
  browserComputeDeviceId,
  nodeRuntimesLabel,
  nodeStatusLabel,
  pairNodeCommand,
  placementTargetLabel,
  samePlacementTarget,
} from "#/lib/compute-placement";
import { lastUsed, shortDay } from "#/lib/devices";
import { requestFailure } from "#/lib/git-access";
import { useOrigin } from "#/lib/origin";
import { usePhone } from "#/lib/phone";
import { useTRPC } from "#/lib/trpc";
import { useSecond } from "#/lib/use-second";

import { Overlay } from "../projects/overlay.tsx";
import { SettingRow, SettingSection } from "./setting-row.tsx";
import { SettingsPage } from "./settings-page.tsx";

const CONTROL = "max-lg:h-11 max-lg:text-base";
const SERVER_VALUE = "__server__";
const ANY_HARDWARE_VALUE = "__any_hardware__";
const ACCOUNT_DEFAULT_VALUE = "__account__";

/**
 * Settings -> Account -> Compute: pair personal computers (`mend node`), see their live status
 * and runtimes, revoke them, and choose the default compute placement for your account and this
 * browser (ADR 0030). Pairing codes are shown once in the dialog and dropped on close (`gcTime: 0`).
 */
export function ComputePage() {
  const trpc = useTRPC();
  const phone = usePhone();
  const [deviceId, setDeviceId] = useState<string | null>(null);

  useEffect(() => {
    setDeviceId(browserComputeDeviceId());
  }, []);

  const nodesRead = useQuery(
    trpc.nodes.list.queryOptions(undefined, { refetchInterval: 15_000, retry: false }),
  );
  const placementRead = useQuery(
    trpc.nodes.getPlacement.queryOptions(deviceId === null ? {} : { deviceId }, { retry: false }),
  );

  const nodes = nodesRead.isPending || nodesRead.isError ? [] : nodesRead.data;

  return (
    <SettingsPage
      page="a-compute"
      intro="Pair your own computers to run your sessions locally on their Docker daemon, and choose where new sessions start by default."
    >
      <PairedComputersSection
        phone={phone}
        nodes={nodes}
        isPending={nodesRead.isPending}
        error={nodesRead.isError ? nodesRead.error : null}
        onRetry={() => void nodesRead.refetch()}
        deviceId={deviceId}
      />
      <DefaultPlacementSection
        phone={phone}
        nodes={nodes}
        deviceId={deviceId}
        placement={placementRead.isPending || placementRead.isError ? null : placementRead.data}
        isPending={placementRead.isPending}
        error={placementRead.isError ? placementRead.error : null}
        onRetry={() => void placementRead.refetch()}
      />
    </SettingsPage>
  );
}

function ListHead({ heads }: { readonly heads: ReadonlyArray<string> }) {
  const [first, ...rest] = heads;
  return (
    <div
      aria-hidden
      className="flex items-center gap-3 border-b border-border py-2 text-row text-muted-foreground max-lg:hidden"
    >
      <span className="w-4" />
      <span className="flex-1">{first}</span>
      {rest.map((head) => (
        <span key={head} className="w-32 flex-none">
          {head}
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
  readonly cells: ReadonlyArray<{ readonly key: string; readonly node: ReactNode }>;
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
        <div key={cell.key} className="w-32 flex-none text-row max-lg:hidden">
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
  isPending,
  error,
  onRetry,
  deviceId,
}: {
  readonly phone: boolean;
  readonly nodes: ReadonlyArray<ComputeNode>;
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
      title="Paired computers"
      count={nodes.length === 0 ? undefined : activeCount}
      description={
        <>
          Each paired computer runs only your own sessions. Connect one by running{" "}
          <code className="font-mono text-meta">mend node pair</code> and{" "}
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
            Pair your desktop or laptop to run sessions on its Docker daemon instead of the server.
          </p>
          <Button className={`mt-2 ${CONTROL}`} onClick={() => setPairingOpen(true)}>
            Pair computer…
          </Button>
        </div>
      ) : (
        <>
          <ListHead heads={["Computer", "Status", "Runtimes", "Last seen"]} />
          <ul aria-label="Paired computers">
            {nodes.map((node) => {
              const status = nodeStatusLabel(node.status);
              const runtimes = nodeRuntimesLabel(node);
              const seen = lastUsed(
                node.lastSeenAt === null ? null : node.lastSeenAt.toISOString(),
                now,
                "Never connected",
              );
              const archLine =
                node.capabilities === null
                  ? `Added ${shortDay(node.createdAt.toISOString(), now)}`
                  : `${node.capabilities.os}/${node.capabilities.arch} · ${node.capabilities.cpuCount} CPU`;
              return (
                <ListRow
                  key={node.id}
                  icon={<LaptopIcon />}
                  name={node.name}
                  sub={
                    phone ? (
                      <span>
                        {status} · <span className="font-mono text-meta">{runtimes}</span> · {seen}
                      </span>
                    ) : (
                      <span className="font-mono text-meta">{archLine}</span>
                    )
                  }
                  cells={[
                    {
                      key: "status",
                      node: <span className="text-muted-foreground">{status}</span>,
                    },
                    {
                      key: "runtimes",
                      node: <span className="font-mono text-meta">{runtimes}</span>,
                    },
                    {
                      key: "seen",
                      node: <span className="text-muted-foreground">{seen}</span>,
                    },
                  ]}
                  action={
                    node.revokedAt !== null || node.status === "revoked" ? (
                      <span className="text-row text-muted-foreground">Revoked</span>
                    ) : (
                      <Button
                        variant="outline"
                        size={phone ? "touch" : "sm"}
                        aria-label={`Revoke ${node.name}`}
                        onClick={() => setRevoking(node)}
                      >
                        Revoke…
                      </Button>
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
      {pairingOpen ? <PairComputerDialog onClose={() => setPairingOpen(false)} /> : null}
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

function PairComputerDialog({ onClose }: { readonly onClose: () => void }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const origin = useOrigin();
  const phone = usePhone();
  const now = useSecond();
  const formId = useId();
  const nameId = useId();
  const [name, setName] = useState("");
  const [pairing, setPairing] = useState<{
    readonly name: string;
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
          ? "Name the computer you want to run sessions on. Mend creates a one-time pairing code valid for 5 minutes."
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
              disabled={create.isPending || trimmed === ""}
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
              onClick={() => create.mutate({ name: pairing.name })}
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
            if (trimmed !== "") create.mutate({ name: trimmed });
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
              placeholder="Workstation"
              autoFocus
              aria-describedby={`${nameId}-help`}
              className="h-9 max-lg:h-11 max-lg:text-base"
              onChange={(event) => setName(event.target.value)}
            />
            <p id={`${nameId}-help`} className="mt-1.5 text-row text-muted-foreground">
              Shown in your session header and compute picker.
            </p>
          </div>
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

function hardwareTargetFromForm(
  selectedValue: string,
  runtime: ComputeNodeRuntime | "auto",
  fallbackToServer: boolean,
): ComputePlacementTarget {
  if (selectedValue === SERVER_VALUE) return { kind: "server" };
  return {
    kind: "local",
    ...(selectedValue === ANY_HARDWARE_VALUE ? {} : { preferredNodeId: selectedValue }),
    ...(runtime === "auto" ? {} : { runtime }),
    fallbackToServer,
  };
}

function DefaultPlacementSection({
  phone,
  nodes,
  deviceId,
  placement,
  isPending,
  error,
  onRetry,
}: {
  readonly phone: boolean;
  readonly nodes: ReadonlyArray<ComputeNode>;
  readonly deviceId: string | null;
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

  const savedAccount: ComputePlacementTarget = placement?.account?.target ?? { kind: "server" };
  const savedDevice: ComputePlacementTarget | null = placement?.device?.target ?? null;

  const [accountDraft, setAccountDraft] = useState<ComputePlacementTarget | null>(null);
  const [deviceDraft, setDeviceDraft] = useState<{
    readonly target: ComputePlacementTarget | null;
  } | null>(null);

  const currentAccount = accountDraft ?? savedAccount;
  const currentDevice = deviceDraft === null ? savedDevice : deviceDraft.target;

  const hardwareByDefault = isHardwarePlacementTarget(currentAccount);
  const accountNodeValue =
    currentAccount.kind === "node"
      ? currentAccount.nodeId
      : currentAccount.kind === "local"
        ? (currentAccount.preferredNodeId ?? ANY_HARDWARE_VALUE)
        : ANY_HARDWARE_VALUE;
  const accountRuntime: ComputeNodeRuntime | "auto" =
    isHardwarePlacementTarget(currentAccount) && currentAccount.runtime !== undefined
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
        : currentDevice.kind === "local"
          ? (currentDevice.preferredNodeId ?? ANY_HARDWARE_VALUE)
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

  const accountSelectId = useId();
  const runtimeSelectId = useId();
  const deviceSelectId = useId();

  const selectedAccountNode =
    accountNodeValue === ANY_HARDWARE_VALUE
      ? undefined
      : active.find((n) => n.id === accountNodeValue);
  const advertisedRuntimes =
    selectedAccountNode !== undefined
      ? (selectedAccountNode.capabilities?.runtimes ?? [])
      : [...new Set(active.flatMap((n) => n.capabilities?.runtimes ?? []))];

  return (
    <SettingSection
      title="Default compute placement"
      description="Choose whether new sessions run on your own hardware or on the Mend server unless you pick another place in the composer."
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
            label="Run sessions on my hardware by default"
            description="New sessions start on your paired computers. Choose Server (cloud) in the composer whenever you want a cloud session."
            note={
              saveAccount.isError ? (
                <p role="alert" className="text-destructive">
                  Mend didn't save this. {requestFailure(saveAccount.error)}
                </p>
              ) : hardwareByDefault && active.length === 0 ? (
                <p className="text-muted-foreground">
                  No paired computer yet. Pair one above, or choose Server (cloud) per session in
                  the composer.
                </p>
              ) : null
            }
            control={
              <Switch
                aria-label="Run sessions on my hardware by default"
                checked={hardwareByDefault}
                disabled={saveAccount.isPending}
                onCheckedChange={(checked) => {
                  const target: ComputePlacementTarget = checked
                    ? { kind: "local", fallbackToServer: false }
                    : { kind: "server" };
                  setAccountDraft(target);
                  saveAccount.mutate({ target, deviceId: null });
                }}
              />
            }
          />
          {hardwareByDefault ? (
            <>
              <SettingRow
                label="Preferred computer"
                labelFor={accountSelectId}
                layout="stack"
                description="Leave on Any online computer to pick from your online paired computers automatically."
                control={
                  <div className="flex items-center gap-2 max-lg:w-full max-lg:flex-col">
                    <NativeSelect
                      id={accountSelectId}
                      value={accountNodeValue}
                      className={`min-w-48 max-lg:w-full ${CONTROL}`}
                      onChange={(event) => {
                        setAccountDraft(
                          hardwareTargetFromForm(
                            event.target.value,
                            accountRuntime,
                            accountFallback,
                          ),
                        );
                      }}
                    >
                      <NativeSelectOption value={ANY_HARDWARE_VALUE}>
                        Any online computer
                      </NativeSelectOption>
                      {active.map((node) => (
                        <NativeSelectOption key={node.id} value={node.id}>
                          {node.name} ({nodeStatusLabel(node.status).toLowerCase()})
                        </NativeSelectOption>
                      ))}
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
                label="Runtime on paired computer"
                labelFor={runtimeSelectId}
                layout="stack"
                description="Leave on Auto to pick the computer's best available runtime."
                control={
                  <NativeSelect
                    id={runtimeSelectId}
                    value={accountRuntime}
                    className={`min-w-40 max-lg:w-full ${CONTROL}`}
                    onChange={(event) => {
                      const val = event.target.value;
                      if (val === "auto" || val === "docker" || val === "host-vm") {
                        setAccountDraft(
                          hardwareTargetFromForm(accountNodeValue, val, accountFallback),
                        );
                      }
                    }}
                  >
                    <NativeSelectOption value="auto">Auto</NativeSelectOption>
                    <NativeSelectOption value="docker">Docker</NativeSelectOption>
                    {advertisedRuntimes.includes("host-vm") || accountRuntime === "host-vm" ? (
                      <NativeSelectOption value="host-vm">Host VM</NativeSelectOption>
                    ) : null}
                  </NativeSelect>
                }
              />
              <SettingRow
                label="Fall back to server when offline"
                description="Start on the Mend server if none of your paired computers are online. Keep this off to opt into cloud sessions explicitly."
                control={
                  <Switch
                    aria-label="Fall back to server when offline"
                    checked={accountFallback}
                    onCheckedChange={(checked) =>
                      setAccountDraft(
                        hardwareTargetFromForm(accountNodeValue, accountRuntime, checked),
                      )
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
                  ? `Following your account default (${placementTargetLabel(savedAccount, nodes)}).`
                  : `Overriding your account default in this browser (${placementTargetLabel(savedDevice, nodes)}).`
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
                            : hardwareTargetFromForm(val, "auto", deviceFallback),
                      });
                    }}
                  >
                    <NativeSelectOption value={ACCOUNT_DEFAULT_VALUE}>
                      Use account default
                    </NativeSelectOption>
                    <NativeSelectOption value={ANY_HARDWARE_VALUE}>
                      My hardware (any online)
                    </NativeSelectOption>
                    {active.map((node) => (
                      <NativeSelectOption key={node.id} value={node.id}>
                        {node.name} ({nodeStatusLabel(node.status).toLowerCase()})
                      </NativeSelectOption>
                    ))}
                    <NativeSelectOption value={SERVER_VALUE}>Server (cloud)</NativeSelectOption>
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
          deviceTarget !== SERVER_VALUE ? (
            <SettingRow
              label="Fall back to server for this browser"
              description="Start on the Mend server if your paired computers are offline when launching from this browser."
              control={
                <Switch
                  aria-label="Fall back to server for this browser"
                  checked={deviceFallback}
                  onCheckedChange={(checked) =>
                    setDeviceDraft({
                      target: hardwareTargetFromForm(deviceTarget, "auto", checked),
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
