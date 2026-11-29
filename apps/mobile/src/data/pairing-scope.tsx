import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useState, type ReactNode } from "react";
import { Keyboard } from "react-native";

import { createAsker, type Asker } from "@/data/ask";
import { followMachineEvents } from "@/data/live-events";
import { openMachine, type Machine } from "@/data/machine";
import { useConfig, type Connection } from "@/data/pairing-config";
import { pairingKeyOf, type PairingKey } from "@/data/pairing-key";

export interface Pairing {
  readonly config: Connection;
  readonly asker: Asker;
  readonly machine: Machine;
}

const PairingContext = createContext<Pairing | null>(null);

export const usePairing = (): Pairing => {
  const pairing = useContext(PairingContext);
  if (pairing === null) throw new Error("usePairing needs a PairingBoundary above it");
  return pairing;
};

export const PairingBoundary = ({ children }: { readonly children: ReactNode }): ReactNode => {
  const config = useConfig();
  if (config === null) return null;
  const key = pairingKeyOf(config);
  return (
    <PairingScope key={key} pairingKey={key} config={config}>
      {children}
    </PairingScope>
  );
};

// A pairing outlives the screens under it: a web history step can mount the root layout afresh.
interface Held {
  readonly client: QueryClient;
  readonly asker: Asker;
  readonly machine: Machine;
  readonly end: () => void;
}
let held: Held | null = null;

const heldFor = (key: PairingKey, config: Connection): Held => {
  if (held?.machine.key !== key) {
    held?.client.clear();
    held?.end();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: 1 },
        // A write the person asked for runs now against its pairing's machine, offline or not:
        // a paused one would sit in this cache, which the next pairing clears.
        mutations: { networkMode: "always" },
      },
    });
    const { machine, end } = openMachine(config);
    // The machine's events re-read what they name for as long as the pairing lasts.
    const stopEvents = followMachineEvents(machine, client);
    held = {
      client,
      asker: createAsker({ beforeAsk: () => Keyboard.dismiss() }),
      machine,
      end: () => {
        stopEvents();
        end();
      },
    };
  }
  return held;
};

const PairingScope = ({
  pairingKey,
  config,
  children,
}: {
  readonly pairingKey: PairingKey;
  readonly config: Connection;
  readonly children: ReactNode;
}): ReactNode => {
  const [{ client, asker, machine }] = useState(() => heldFor(pairingKey, config));
  return (
    <PairingContext.Provider value={{ config, asker, machine }}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </PairingContext.Provider>
  );
};
