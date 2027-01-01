import { isPlaceAlwaysChoice } from "@shared/integrations";
import type { IntegrationAsk } from "@shared/writeAsk";
import type { IntegrationPlaceKeep, IntegrationSettingsStore } from "./store";

/** The most choices kept for one connection; the oldest go first. */
const KEEPS_PER_CONNECTION = 32;

/**
 * The Always choices the app sent to a place's question for the captain
 * (INF-9048): `IntegrationsService` is their one writer. A place such as
 * Gmail keeps an Always choice on its own side, out of the app's reach, so
 * Settings says under the action that the place stopped asking, and the
 * record goes with the connection it was sent through.
 */
export class IntegrationPlaceKeeps {
  constructor(
    private readonly store: IntegrationSettingsStore,
    private readonly now: () => number,
  ) {}

  /**
   * Keep the captain's pick on `ask`'s question when it is an Always choice,
   * as it is sent through the connection `ref`; answers whether one was kept.
   * The same choice for the same call again only moves its time.
   */
  keep(ref: string, ask: IntegrationAsk, picked: string): boolean {
    const confirm = ask.confirm;
    // A question kept before it named its call says nothing of which call
    // the choice stops, so it is not kept, as the card takes it for no send.
    const tool = confirm?.tool ?? confirm?.step;
    if (!confirm || tool === undefined || !isPlaceAlwaysChoice(picked)) return false;
    const label = confirm.options.find((option) => option.value === picked)?.label ?? picked;
    const keep: IntegrationPlaceKeep = {
      action: ask.action,
      tool,
      choice: picked,
      label,
      asker: confirm.asker ?? ask.place,
      at: this.now(),
    };
    if (!this.store.placeKeepFits(keep)) return false;
    const all = this.store.placeKeeps();
    const others = (all[ref] ?? []).filter(
      (kept) =>
        !(kept.action === keep.action && kept.tool === keep.tool && kept.choice === keep.choice),
    );
    all[ref] = [...others, keep].slice(-KEEPS_PER_CONNECTION);
    this.store.writePlaceKeeps(all);
    return true;
  }

  /**
   * Forget the choices of every connection not among `refs`: one signed out
   * or replaced (a new reference) is another connection, whose place may
   * ask again.
   */
  prune(refs: readonly string[]): void {
    const all = this.store.placeKeeps();
    const valid = Object.fromEntries(Object.entries(all).filter(([ref]) => refs.includes(ref)));
    this.store.pruneGrants(all, valid, () => this.store.writePlaceKeeps(valid));
  }

  /**
   * The newest choice that stopped the place asking about the call `action`
   * is named for, on the connection `ref`; a step's choice is not one. A
   * view of many actions passes its one read of the choices (`RuleReads`).
   */
  keptFor(
    ref: string,
    action: string,
    reads: Pick<IntegrationSettingsStore, "placeKeeps"> = this.store,
    tool = action,
  ): IntegrationPlaceKeep | undefined {
    return (reads.placeKeeps()[ref] ?? [])
      .filter((kept) => kept.action === action && kept.tool === tool)
      .reduce<IntegrationPlaceKeep | undefined>(
        (newest, kept) => (!newest || kept.at >= newest.at ? kept : newest),
        undefined,
      );
  }
}
