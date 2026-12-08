// Pure helpers for the two lists of a connection's actions in the 应用连接 drawers (ADR 0114):
// 不问你 and 先问你, between which the owner moves actions. Kept free of React so the list
// logic is directly testable.

import type { ActionChoice, ConnectionActionView, ConnectionRef } from "@agentherd/host/api";

/** The two lists, in the order the drawer shows them, with what the owner reads. */
export const CHOICE_LISTS: readonly { choice: ActionChoice; title: string; note: string }[] = [
  { choice: "allow", title: "直接做", note: "不问你" },
  { choice: "ask", title: "先问你", note: "发卡片，你点头才做" },
];

/** What the action does now: the owner's choice, or the standard when there is none. */
export function actionChoice(action: ConnectionActionView): ActionChoice {
  return action.choice ?? action.standard;
}

/** The other list. */
export function otherChoice(choice: ActionChoice): ActionChoice {
  return choice === "ask" ? "allow" : "ask";
}

/** What to store when the owner moves an action to `next`: null when it is the standard. */
export function storedChoice(next: ActionChoice, standard: ActionChoice): ActionChoice | null {
  return next === standard ? null : next;
}

/** True when the owner moved the action out of its standard list. */
export function moved(action: ConnectionActionView): boolean {
  return actionChoice(action) !== action.standard;
}

/** The tooltip of an action: what it does, where it stands by default, how to move it. */
export function actionTip(action: ConnectionActionView): string {
  const lines = [action.label];
  if (action.detail !== undefined && action.detail !== "") lines.push(action.detail);
  if (moved(action)) lines.push(action.standard === "ask" ? "默认先问你。" : "默认不问你。");
  lines.push("点一下或拖到另一栏就能换。");
  return lines.join("\n");
}

/** The list after the owner moves `key` to `next`; moving it back to its standard drops the choice. */
export function withChoice(
  actions: readonly ConnectionActionView[],
  key: string,
  next: ActionChoice,
): ConnectionActionView[] {
  return actions.map((a) => {
    if (a.key !== key) return a;
    const { choice: _old, ...rest } = a;
    return next === a.standard ? rest : { ...rest, choice: next };
  });
}

/** The actions in each list, in their order. */
export function splitActions(
  actions: readonly ConnectionActionView[],
): Record<ActionChoice, ConnectionActionView[]> {
  const lists: Record<ActionChoice, ConnectionActionView[]> = { allow: [], ask: [] };
  for (const action of actions) lists[actionChoice(action)].push(action);
  return lists;
}

/** One string per connection, so a drawer reloads its lists when it shows another one. */
export function connectionKey(ref: ConnectionRef): string {
  switch (ref.kind) {
    case "social":
      return `social:${ref.platform}`;
    case "plugin":
      return `plugin:${ref.id}`;
    case "composio":
      return `composio:${ref.slug}`;
    default:
      return ref.kind;
  }
}
