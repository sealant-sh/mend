import { PromptInputModel } from "@mend/ui/components/prompt-input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@mend/ui/components/ui/dropdown-menu";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";

import { agentModelsQuery } from "#/lib/queries.ts";
import { choices, defaultModel, effortFor, effortLabel, effortsOf, modelLabel } from "#/lib/models.ts";

const AGENT_NAMES: Readonly<Record<string, string>> = { codex: "Codex", claude: "Claude Code" };

/** A turn's model and effort: "" each for the agent's default. */
export interface Choice {
  readonly model: string;
  readonly effort: string;
}

/** A menu row: 44px on a phone, as every other touch target. */
const ROW = "max-lg:min-h-11";

/**
 * The model and effort pickers (docs/blood-agents.md, "Model and effort"): the agent's own list for
 * the person's login, newest, by the names the agent gives; only the efforts the chosen model
 * takes. Before the first list, the agent's default, and the words that the list comes after the
 * first session. The agent decides what it takes: a choice it refuses fails the turn, in its words.
 *
 * The default is "Default model", never a name: a repository's own settings may name another, and
 * Mend leaves that alone. A choice the list doesn't hold (typed in the CLI, or gone since) shows by
 * its own name, ticked, so nothing changes without a word on the next send.
 */
export function ModelPicker({ agent, value, onChange, size = "default", disabled = false, compact = false }: { readonly agent: string; readonly value: Choice; readonly onChange: (c: Choice) => void; readonly size?: "default" | "touch"; readonly disabled?: boolean; readonly compact?: boolean }) {
  const q = useQuery(agentModelsQuery(agent));
  const list = q.data;
  const models = choices(list);
  const efforts = effortsOf(list, value.model);
  const name = AGENT_NAMES[agent] ?? agent;
  const fallback = defaultModel(list);
  const offModel = value.model !== "" && !models.some((m) => m.id === value.model);
  const offEffort = value.effort !== "" && !efforts.includes(value.effort);
  const model = modelLabel(list, value.model);
  const effort = effortLabel(value.effort);
  // In a phone's composer the row is short: the effort's own word, or "Effort"; the menu says it whole.
  const effortShown = !compact ? effort : value.effort === "" ? "Effort" : `${value.effort.charAt(0).toUpperCase()}${value.effort.slice(1)}`;
  // A long name is cut, never the send button moved: the trigger shrinks, its words end in "…".
  const trigger = "min-w-0 max-w-44 shrink max-lg:max-w-40";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<PromptInputModel size={size} disabled={disabled} aria-label={`Model: ${model}`} title={model} className={trigger} />}>
          <span className="min-w-0 truncate">{model}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72 max-w-[calc(100vw-2rem)]">
          <DropdownMenuRadioGroup value={value.model} onValueChange={(m) => onChange({ model: String(m), effort: effortFor(list, String(m), value.effort) })}>
            <DropdownMenuRadioItem value="" className={ROW} closeOnClick>
              <span className="grid min-w-0">
                <span>Default model</span>
                {fallback === undefined ? null : <span className="text-meta text-muted-foreground">{fallback.name}, unless the project sets its own</span>}
              </span>
            </DropdownMenuRadioItem>
            {models.map((m) => (
              <DropdownMenuRadioItem key={m.id} value={m.id} className={ROW} closeOnClick>
                <span className="truncate">{m.name}</span>
              </DropdownMenuRadioItem>
            ))}
            {offModel ? (
              <DropdownMenuRadioItem value={value.model} className={ROW} closeOnClick>
                <span className="truncate">{value.model}</span>
              </DropdownMenuRadioItem>
            ) : null}
          </DropdownMenuRadioGroup>
          {models.length === 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel className="font-normal text-muted-foreground">{q.isPending ? "Reading the list of models…" : `The list of ${name}'s models comes after your first session with it.`}</DropdownMenuLabel>
              </DropdownMenuGroup>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {efforts.length === 0 && value.effort === "" ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger render={<PromptInputModel size={size} disabled={disabled} aria-label={`Effort: ${effort}`} title={effort} className={compact ? "shrink-0" : cn(trigger, "max-lg:max-w-36")} />}>
            <span className="min-w-0 truncate">{effortShown}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuRadioGroup value={value.effort} onValueChange={(e) => onChange({ model: value.model, effort: String(e) })}>
              <DropdownMenuRadioItem value="" className={ROW} closeOnClick>
                {effortLabel("")}
              </DropdownMenuRadioItem>
              {efforts.map((e) => (
                <DropdownMenuRadioItem key={e} value={e} className={ROW} closeOnClick>
                  {effortLabel(e)}
                </DropdownMenuRadioItem>
              ))}
              {offEffort ? (
                <DropdownMenuRadioItem value={value.effort} className={ROW} closeOnClick>
                  {effortLabel(value.effort)}
                </DropdownMenuRadioItem>
              ) : null}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}
