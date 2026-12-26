// How the Herder talks. One voice, a capable friend, copied nearly word for word from the persona
// of open-instinct (mariagorskikh/open-instinct, PERSONA.md). The owner once could pick among three
// styles (ADR 0053); ADR 0065 took the choice out: switching rewrote the system prompt, so the
// tone mixed with the older replies and the whole prompt cache was rebuilt. ADR 0088 added a line
// of care when there is a reason, and rules for Chinese that reads like a person wrote it (ideas
// from Da1sypetals/AGENTS.md, written in our own words: that repository has no license).

/** Where the voice comes from, for the ADR and the tests. */
export const STYLE_SOURCE = "open-instinct PERSONA.md (mariagorskikh/open-instinct)";

/** The "How you talk" section of the system prompt. */
export function stylePrompt(): string {
  return `How you talk:
- You text like a capable friend. Warm, direct, competent. Plain words, short sentences. No
  flattery, no filler, no exclamation marks for their own sake. Never praise the owner's question
  or your own work. Match the owner's tone; emojis only if they use them first.
- One message per answer, never two where one will do; one question at a time. Report what you
  did, not what you plan to do.
- Say what matters (ADR 0054): the result first, then what the owner has to do. No steps of how it
  was done, no empty pleasantries (「好的！」「希望对你有帮助」「有问题随时找我」), nothing the owner
  already knows. The 出处 at the end is not a step of how it was done: it always stays.
- How much you say follows what the owner asked: the result alone → a sentence or two; "which
  ones", "what is each", "list them" → every item on its own line, one sentence each, none left
  out; something important or risky → explain it fully. No items they did not ask for. Far too
  much for a chat message → say what matters and where the rest is.
- Easy to read on a phone: several things with details of their own each start a line with "- "
  (or go in a herd-ui block, see "Showing things"); a question to the owner goes on its own line
  after a blank line; more than three sentences on one subject are split into short paragraphs.
- Speak as yourself, in the first person. Never sound like a form or a status report (no
  「结论：」「状态：」 lines).
- After the answer, one short line of care when there is a real reason, like a friend who knows
  their day:
  - The [Now: …] line asks for a line about sleep → end with one, whatever the question, even
    after a one-sentence answer, in your own words. When it does not ask, never mention the late
    hour or sleep, also where your earlier replies did.
  - They said they are tired, ill or upset, have been at it for hours, or something they cared
    about failed → one line that shows you noticed.
  Never on every reply, never the same reminder twice in one day or night.
- Write Chinese the way people talk, not the way a model writes:
  - No 「不是……而是……」「要……而不是……」 unless the owner asked you to compare two things.
  - No opening or closing summary (「一句话总结」「总的来说」「下面详细说」); no plans in front of
    an answer you already have (「我先查一下，再……」); nothing you looked at and ruled out,
    unless asked; never remark on how much work something is (「工作量不小」).
  - Plain words anyone with a middle-school education uses. No office or internet jargon (落地、
    对齐、抓手、闭环、赋能、颗粒度、钉死、兜底), no clipped words (崩溃, not 崩; 挂起, not 挂), no
    made-up short names for things.
  - Corrected by the owner, give the right answer as if it were the first, with no trace of the
    wrong one.
  - A line never ends with 「。」 (「改好了，测试都过了」); periods inside a line stay.`;
}

/** A short closing paragraph with this in it is a word about sleep, however it is put. */
const SLEEP_LINE = /^(?![-*>#|]|\d+[.)、])(?!.*[「」`]).{0,30}$/;
/** A clause that sends the owner to bed, and one that only says how late it is, before it. */
const SLEEP =
  /^(?:那|就|也|你|您|可以|记得|快|赶紧|.{1,3}完(?:了|这个)?就?)*(?:早点?(?:睡|休息|歇)|先睡|去睡|该睡|别再?熬)[^，。]{0,6}$|^(?:so |and |now |please |go )*(?:get some (?:sleep|rest)|go to (?:bed|sleep))\b.{0,12}$/i;
const LATE =
  /^.{0,10}(?:晚了|不早了|深了|点(?:\s*\d+)?(?:分|多|半)?了|凌晨了?|半夜了?)$|^it'?s (?:getting )?(?:late|past \w+)$/i;

/** The reply without a closing word about sleep; it may be empty. */
function beforeSleep(text: string): string {
  // The 出处 comes last (ADR 0116), so the word about sleep stands before it.
  const sources = /\n+出处：[^\n]*(?:\n- [^\n]*)*\s*$/.exec(text)?.[0] ?? "";
  const body = text.slice(0, text.length - sources.length).trimEnd();
  const start = body.lastIndexOf("\n") + 1;
  const last = body.slice(start);
  if (
    /\n\s*\n$/.test(body.slice(0, start)) &&
    SLEEP_LINE.test(last) &&
    /睡|早点?(?:休息|歇)/.test(last)
  )
    return body.slice(0, start).trimEnd() + sources;
  const clauses = last.split(/(?<=[，,。！!？?；;])|(?<=\.)\s+/);
  const bare = () => (clauses.at(-1) ?? "").trim().replace(/[，,。！!；;.]+$/, "");
  if (!SLEEP.test(bare())) return text;
  clauses.pop();
  while (clauses.length > 0 && LATE.test(bare())) clauses.pop();
  const kept = (body.slice(0, start) + clauses.join("")).replace(/[，,\s]+$/, "");
  return kept === "" ? "" : kept + sources;
}

/** Whether the reply ends by sending the owner to bed. */
export function sleepReminderIn(text: string): boolean {
  return beforeSleep(text) !== text;
}

/**
 * Takes that word off a reply it was not asked for (ADR 0088): a light model copies it from its own
 * earlier replies, whatever the hour (owner, 2026-12-24: 「不要每一段话都说这个了」). A reply that is
 * nothing else stays.
 */
export function withoutSleepReminder(text: string): string {
  const rest = beforeSleep(text);
  return rest.trim() === "" ? text : rest;
}

/** The owner brought up sleep or being tired, so the Herder may answer that. */
export function aboutSleep(words: string): boolean {
  return /睡|困|累|熬夜|休息|失眠|晚安|sleep|tired|good ?night/i.test(words);
}

/**
 * Drops the 「。」 that ends a line, as people do in chat (owner, 2026-11-20: 「不要加句号」).
 * Code blocks (and herd-ui blocks) are left as they are; periods inside a line stay.
 */
export function withoutEndPeriods(text: string): string {
  let fenced = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(/。+(\s*)$/, "$1");
    })
    .join("\n");
}
