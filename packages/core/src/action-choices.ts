// What the owner chose for each connection action (ADR 0114): ask first, or run without asking.
// Kept in herd.db state, only the choices that differ from the standard. A stored value that is
// not a choice throws, so the pipeline asks the owner (ADR 0007).

import type { ActionChoice } from "./pipeline.ts";
import type { Store } from "./store.ts";

export const ACTION_CHOICES_KEY = "connection.actionChoices";

/** The owner's choices by action key. Throws when what is stored is not a set of choices. */
export function readActionChoices(store: Pick<Store, "getState">): Record<string, ActionChoice> {
  const raw = store.getState<unknown>(ACTION_CHOICES_KEY);
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("stored action choices are not an object");
  }
  const out: Record<string, ActionChoice> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== "ask" && value !== "allow")
      throw new Error(`stored choice for ${key} is unknown`);
    out[key] = value;
  }
  return out;
}

/** Sets one action to ask or run; null forgets the choice, so the standard applies again. */
export function writeActionChoice(
  store: Pick<Store, "getState" | "setState">,
  key: string,
  choice: ActionChoice | null,
): Record<string, ActionChoice> {
  if (!/^(app|lark):\S+$/.test(key)) throw new Error(`not an action key: ${key}`);
  // Keep every valid choice of a broken record; until now each lookup asked the owner.
  const raw = store.getState<unknown>(ACTION_CHOICES_KEY);
  const current: Record<string, ActionChoice> = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (v === "ask" || v === "allow") current[k] = v;
  }
  if (choice === null) delete current[key];
  else current[key] = choice;
  store.setState(ACTION_CHOICES_KEY, current);
  return current;
}
