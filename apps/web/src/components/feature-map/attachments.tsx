import type { MapFile } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { useQueryClient } from "@tanstack/react-query";
import { PaperclipIcon } from "lucide-react";
import { useState } from "react";

import { useTRPC } from "#/lib/trpc";

import { uid } from "./model.ts";

const types = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "video/webm",
  "text/plain",
] as const;

export function FilePicker({
  files,
  set,
  blocked,
}: {
  files: readonly MapFile[];
  set: (v: readonly MapFile[]) => void;
  blocked: (fail: boolean) => void;
}) {
  const [failed, fail] = useState<File | null>(null);
  const [reading, read] = useState(false);
  const add = async (file: File) => {
    const type =
      types.find((t) => t === file.type) ?? (/\.(txt|log)$/i.test(file.name) ? "text/plain" : null);
    blocked(true);
    if (
      !type ||
      files.length >= 8 ||
      !file.size ||
      (file.size * 4) / 3 + files.reduce((n, f) => n + (f.data?.length ?? 0), 0) > 16_777_216
    ) {
      fail(file);
      return;
    }
    read(true);
    try {
      const reader = new FileReader();
      const data = await new Promise<string>((resolve, reject) => {
        reader.addEventListener("error", () => reject(reader.error));
        reader.addEventListener("load", () =>
          resolve(typeof reader.result === "string" ? (reader.result.split(",")[1] ?? "") : ""),
        );
        reader.readAsDataURL(file);
      });
      set([
        ...files,
        { id: uid(), name: file.name.trim().slice(0, 240).trim() || "Attachment", type, data },
      ]);
      fail(null);
      blocked(false);
    } catch {
      fail(file);
    } finally {
      read(false);
    }
  };
  return (
    <div className="grid gap-2">
      <label htmlFor="map-attachment">
        Attach a screenshot, video or log
        <Input
          id="map-attachment"
          type="file"
          accept={types.join(",") + ",.log"}
          disabled={reading}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void add(file);
          }}
        />
      </label>
      <span className="text-meta text-muted-foreground">
        Up to 8 files and 12 MB per save. Visible to everyone on this project.
      </span>
      {reading && <p>Reading file…</p>}
      {failed && (
        <div role="alert">
          Couldn’t attach {failed.name}. Check the format and size.
          <Button variant="link" onClick={() => void add(failed)}>
            Retry
          </Button>
          <Button
            variant="link"
            onClick={() => {
              if (window.confirm("Continue without " + failed.name + "?")) {
                fail(null);
                blocked(false);
              }
            }}
          >
            Remove
          </Button>
        </div>
      )}
      {files.map((f) => (
        <div key={f.id} className="flex items-center gap-2">
          <PaperclipIcon className="size-4" />
          {f.name}
          <Button
            variant="link"
            disabled={reading}
            onClick={() => set(files.filter((i) => i.id !== f.id))}
          >
            Remove
          </Button>
        </div>
      ))}
    </div>
  );
}

export function Attachments({
  files,
  project,
}: {
  files: readonly MapFile[] | undefined;
  project: string;
}) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const [error, setError] = useState("");
  const download = async (f: MapFile) => {
    setError("");
    try {
      const { data } = await client.fetchQuery(
        trpc.projects.featureFile.queryOptions(
          { id: project, file: f.id },
          { gcTime: 0, retry: false },
        ),
      );
      if (!data) throw new Error();
      const link = document.createElement("a");
      const url = URL.createObjectURL(
        new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: f.type }),
      );
      link.href = url;
      link.download = f.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setError("Couldn’t download " + f.name + ". Select the file to retry.");
    }
  };
  if (!files?.length) return null;
  return (
    <section>
      <h3 className="font-semibold">Attachments</h3>
      {files.map((f) => (
        <Button variant="link" key={f.id} onClick={() => void download(f)}>
          <PaperclipIcon />
          {f.name}
        </Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
