import type { MapFile } from "@mend/domain/workbench";
import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { useState } from "react";

import { EvButton } from "@/components/button";
import { Panel, PanelRow } from "@/components/panel";
import { BodyText } from "@/components/typography";
import { usePairing } from "@/data/pairing-scope";

export function Attachment({ file, route }: { file: MapFile; route: string }) {
  const { machine } = usePairing();
  const [open, set] = useState(false);
  const query = useQuery({
    queryKey: ["feature-file", route, file.id],
    queryFn: () => machine.read<{ data: string | null }>(route + "/files/" + file.id),
    enabled: open,
    gcTime: 0,
  });
  const data = query.data?.data;
  return (
    <Panel>
      <PanelRow first>
        <EvButton label={file.name} variant="ghost" onPress={() => set(!open)} />
        {open ? (
          query.isPending ? (
            <BodyText>Loading…</BodyText>
          ) : !data ? (
            <BodyText>File unavailable.</BodyText>
          ) : file.type.startsWith("image/") ? (
            <Image
              source={{ uri: "data:" + file.type + ";base64," + data }}
              contentFit="contain"
              style={{ width: "100%", height: 300 }}
            />
          ) : file.type === "text/plain" ? (
            <BodyText>
              {new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)))}
            </BodyText>
          ) : (
            <BodyText>Open this video in Mend on the web.</BodyText>
          )
        ) : null}
      </PanelRow>
    </Panel>
  );
}
