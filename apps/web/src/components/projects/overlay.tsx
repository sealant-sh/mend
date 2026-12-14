import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@mend/ui/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@mend/ui/components/ui/sheet";
import { cn } from "@mend/ui/lib/utils";
import type { ReactNode, RefObject } from "react";

import { usePhone } from "#/lib/phone";

/**
 * A dialog on a wide screen and a sheet from the bottom on a phone (Doop "Dialog" and "Phone
 * sheet"), with the same title, words, body and buttons. `size` is the dialog's width: `sm` for a
 * confirmation, `md` for a form, `lg` for a long form. Neither is ever taller than the window: the
 * title and the buttons stay put and the body scrolls between them (SLNT-1242). A list in the body
 * that should scroll on its own, keeping what is under it in view, takes `min-h-0
 * overflow-y-auto`. `finalFocus` is where focus goes when it closes, for a dialog opened from a
 * menu item that is gone by then.
 */
export function Overlay({
  open,
  onOpenChange,
  title,
  description,
  size,
  children,
  footer,
  finalFocus,
  showCloseButton = true,
  fullHeightOnPhone = false,
}: {
  readonly open: boolean;
  readonly showCloseButton?: boolean;
  readonly fullHeightOnPhone?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description?: ReactNode;
  readonly size: "sm" | "md" | "lg";
  readonly children?: ReactNode;
  readonly footer: ReactNode;
  readonly finalFocus?: RefObject<HTMLElement | null>;
}) {
  const phone = usePhone();
  if (phone)
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          showCloseButton={showCloseButton}
          finalFocus={finalFocus}
          className={cn(
            "max-h-[92dvh] gap-0 rounded-t-xl pb-[env(safe-area-inset-bottom)]",
            fullHeightOnPhone &&
              "data-[side=bottom]:h-dvh max-h-dvh rounded-none [&_button]:min-h-11 [&_input:not([type=checkbox])]:min-h-11 [&_select]:min-h-11 [&_summary]:min-h-11 [&_label:has(input[type=checkbox])]:min-h-11",
          )}
        >
          <span aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-border" />
          <SheetHeader className="border-b px-5 pt-3 pb-3">
            <SheetTitle className="pr-10 text-title font-semibold">{title}</SheetTitle>
            {description === undefined ? null : (
              <SheetDescription className="text-prose">{description}</SheetDescription>
            )}
          </SheetHeader>
          {children === undefined || children === null ? null : (
            <div
              className={cn(
                "flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-4 text-prose",
                fullHeightOnPhone && "flex-1",
              )}
            >
              {children}
            </div>
          )}
          {footer === null ? null : (
            <SheetFooter className="flex-row border-t px-5 pt-3 pb-4 *:flex-1">
              {footer}
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>
    );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={showCloseButton}
        size={size}
        finalFocus={finalFocus}
        className={cn(size !== "sm" && "gap-5")}
      >
        <DialogHeader className="pr-8">
          <DialogTitle>{title}</DialogTitle>
          {description === undefined ? null : <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children === undefined || children === null ? null : (
          <DialogBody className="min-w-0">{children}</DialogBody>
        )}
        {/* Sheet's dialog ends with its buttons on the sheet itself, with no band under them. */}
        {footer === null ? null : <div className="flex justify-end gap-2.5 pt-1">{footer}</div>}
      </DialogContent>
    </Dialog>
  );
}
