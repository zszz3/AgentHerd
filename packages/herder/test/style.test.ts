import { describe, expect, it } from "vitest";
import { sleepReminderIn, withoutEndPeriods, withoutSleepReminder } from "../src/style.ts";

describe("chat style (ADR 0088)", () => {
  it("drops the 。 that ends a line, keeps the ones inside", () => {
    expect(withoutEndPeriods("现在 11 点 33 分；感冒了就别熬太晚，把药吃了、早点歇。")).toBe(
      "现在 11 点 33 分；感冒了就别熬太晚，把药吃了、早点歇",
    );
    expect(withoutEndPeriods("做完了。清单在 ~/notes.md。\n\n- 第一项。\n- 第二项")).toBe(
      "做完了。清单在 ~/notes.md\n\n- 第一项\n- 第二项",
    );
    expect(withoutEndPeriods("好的。。  ")).toBe("好的  ");
  });

  it("leaves code and herd-ui blocks as they are", () => {
    const block = '```herd-ui\n{"items":[{"type":"text","content":"完成。"}]}\n```';
    expect(withoutEndPeriods(`看下面。\n${block}\n就这些。`)).toBe(`看下面\n${block}\n就这些`);
    expect(withoutEndPeriods("```\necho 。\n```")).toBe("```\necho 。\n```");
  });

  it("takes a word about sleep off the end, and nothing else (ADR 0088)", () => {
    // What the Herder really wrote on 2026-12-23 and 2026-12-24, before midnight.
    for (const line of [
      "快 11 点了，弄完早点睡",
      "快 11 点了，早点睡。",
      "挺晚了，弄完早点睡",
      "很晚了，记得早点睡",
      "夜挺深了，早点睡。",
      "It's late, get some sleep.",
      "弄好了早点睡",
      "快睡了，明天再看也行",
    ]) {
      expect(withoutSleepReminder(`要我存成文档吗？\n\n${line}`)).toBe("要我存成文档吗？");
      expect(sleepReminderIn(`改好了\n\n${line}`)).toBe(true);
    }
    expect(withoutSleepReminder("用 git reset --soft HEAD~1，改动还留着。挺晚了，早点睡")).toBe(
      "用 git reset --soft HEAD~1，改动还留着。",
    );
    expect(withoutSleepReminder("改好了，早点睡")).toBe("改好了");
    expect(withoutSleepReminder("要我把它存成文档吗？早点睡")).toBe("要我把它存成文档吗？");
    expect(withoutSleepReminder("用 git revert\n\n夜深了，处理完早点睡")).toBe("用 git revert");
    const sources = "\n\n出处：\n- 甲 https://a.example\n- 乙 https://b.example";
    expect(withoutSleepReminder(`找到两个\n\n快 11 点了，早点睡${sources}`)).toBe(
      `找到两个${sources}`,
    );
  });

  it("keeps a reply that is about sleep", () => {
    for (const text of [
      "早点睡",
      "这个 App 的功能是提醒用户早点睡",
      "- 第一条：晚上 11 点提醒你早点睡\n- 第二条：早上 7 点叫你",
      "SQLite 同一时间只能一个写，别的排队",
      "叫醒进程用 wakeup\n\n- 睡眠中的进程",
      "两个状态：\n\n「睡眠」和「运行」",
      "看这段\n```\n早点睡\n```",
    ]) {
      expect(withoutSleepReminder(text)).toBe(text);
    }
  });
});
