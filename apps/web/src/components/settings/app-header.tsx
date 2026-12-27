import type { ReactNode } from "react";

/** One app's heading row: its mark, its name, what stands, and its buttons. */
export function AppHeader({
  mark,
  name,
  line,
  note,
  control,
}: {
  readonly mark: ReactNode;
  readonly name: string;
  readonly line: ReactNode;
  readonly note?: ReactNode;
  readonly control?: ReactNode;
}) {
  return (
    <div className="mt-10 flex items-start gap-3 border-b border-border py-3.5 first:mt-0 max-lg:flex-wrap max-lg:px-4">
      <span className="mt-0.5 flex size-5 flex-none items-center justify-center text-foreground [&_svg]:size-4.5">
        {mark}
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="text-lead font-semibold">{name}</h2>
        <p className="mt-0.5 text-row text-pretty text-muted-foreground">{line}</p>
        {note === undefined || note === null ? null : (
          <p className="mt-1.5 flex gap-1.5 text-meta text-muted-foreground [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:shrink-0">
            {note}
          </p>
        )}
      </div>
      {control === undefined ? null : (
        <div className="flex flex-none flex-wrap items-center justify-end gap-2 max-lg:w-full max-lg:pl-8 max-lg:*:flex-1">
          {control}
        </div>
      )}
    </div>
  );
}
