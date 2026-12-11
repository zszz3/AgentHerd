import { describe, expect, it } from "vitest";
import { herdUiPrompt } from "../src/herd-ui-prompt.ts";
import { repostsLast } from "../src/lookup.ts";
import { systemPrompt } from "../src/prompt.ts";
import {
  checkSources,
  isRepost,
  type LinkMessage,
  linkKey,
  linksIn,
  REPOST_NOTE,
  type SeenLinks,
  SOURCES_UNREAD,
  SOURCES_UNSEEN,
  seenLinks,
  withoutSourceCards,
} from "../src/sources.ts";

/** The prompt with its line breaks folded, so a check does not depend on where a line wraps. */
const flat = (s: string): string => s.replace(/\s+/g, " ");

const keys = (links: string[]) => new Set(links.map(linkKey));
const seen = (...links: string[]): SeenLinks => ({ read: keys(links), listed: new Set() });

describe("the prompt asks for 出处 (ADR 0116)", () => {
  it("asks to look facts up first, to end with the pages used, and to say when nothing was looked up", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const prompt = systemPrompt(locale);
      expect(flat(prompt)).toContain("your first step is web_search");
      expect(flat(prompt)).toContain("one page on one line, 「出处：<title> <link>」");
      expect(flat(prompt)).toContain("「出处：没查，凭我知道的」");
      expect(flat(prompt)).toContain("a result marked 汇总页 only when nothing else has it");
    }
  });

  it("keeps a page the answer only took a fact from out of the herd-ui block", () => {
    expect(flat(herdUiPrompt())).toContain(
      "A page you only took a fact from is named in the 出处 line",
    );
  });
});

describe("links in a reply (ADR 0116)", () => {
  it("stops a link at the punctuation and brackets around it", () => {
    expect(
      linksIn("看这里 https://a.com/x。还有（https://b.com/y）和 [B](https://c.com/z)."),
    ).toEqual(["https://a.com/x", "https://b.com/y", "https://c.com/z"]);
    expect(linksIn("https://en.wikipedia.org/wiki/Go_(programming_language)")).toEqual([
      "https://en.wikipedia.org/wiki/Go_(programming_language)",
    ]);
  });

  it("gives one key to the ways one page is written", () => {
    const key = linkKey("https://zh.wikipedia.org/wiki/%E5%AD%97%E8%8A%82%E8%B7%B3%E5%8A%A8");
    expect(linkKey("http://www.zh.wikipedia.org/wiki/字节跳动/")).toBe(key);
    expect(linkKey("https://zh.m.wikipedia.org/wiki/字节跳动")).toBe(key);
    expect(linkKey("https://a.com/p?utm_source=x&b=2&a=1#top")).toBe(
      linkKey("https://a.com/p?a=1&b=2"),
    );
    expect(linkKey("https://a.com/p?id=1")).not.toBe(linkKey("https://a.com/p?id=2"));
  });
});

describe("links the conversation showed (ADR 0116)", () => {
  const call = (id: string, url: string): LinkMessage => ({
    role: "assistant",
    content: [
      { type: "text", text: "我先看看 https://made.up/a" },
      { type: "toolCall", id, arguments: { url } },
    ],
  });

  it("counts the owner, tool results and pages a tool read, never the Herder's own words", () => {
    const messages: LinkMessage[] = [
      { role: "user", content: "看下 https://owner.com/post" },
      call("c1", "https://read.com/page"),
      {
        role: "toolResult",
        toolCallId: "c1",
        content: [{ type: "text", text: "see https://in-page.com" }],
      },
      call("c2", "https://broken.com/page"),
      {
        role: "toolResult",
        toolCallId: "c2",
        isError: true,
        content: [{ type: "text", text: "failed" }],
      },
      { role: "assistant", content: [{ type: "text", text: "出处：\n- https://earlier.made.up" }] },
    ];
    const { read, listed } = seenLinks(messages);
    for (const link of ["https://owner.com/post", "https://read.com/page", "https://in-page.com"]) {
      expect(read.has(linkKey(link))).toBe(true);
    }
    for (const link of [
      "https://made.up/a",
      "https://broken.com/page",
      "https://earlier.made.up",
    ]) {
      expect(read.has(linkKey(link)) || listed.has(linkKey(link))).toBe(false);
    }
  });

  it("counts a web_search result as listed, until a tool reads the page", () => {
    const search: LinkMessage = {
      role: "toolResult",
      toolCallId: "s1",
      toolName: "web_search",
      content: [
        {
          type: "text",
          text: [
            "1. 腾讯新闻\n   https://news.qq.com/rain/a/20250910A00RXL00\n   8999元起",
            "2. 百度文库\n   https://word.baidu.com/view/0053dcaf.html\n   直降1000元",
            "3. spf13/cobra ★ 40000\n   https://github.com/spf13/cobra",
          ].join("\n"),
        },
      ],
    };
    const messages: LinkMessage[] = [
      { role: "assistant", content: [{ type: "toolCall", id: "s1", arguments: { query: "x" } }] },
      search,
      call("r1", "https://news.qq.com/rain/a/20250910A00RXL00"),
      { role: "toolResult", toolCallId: "r1", toolName: "web_read", content: "page" },
    ];
    const { read, listed } = seenLinks(messages);
    expect([...listed]).toEqual([linkKey("https://word.baidu.com/view/0053dcaf.html")]);
    expect(read.has(linkKey("https://news.qq.com/rain/a/20250910A00RXL00"))).toBe(true);
    // GitHub's facts come from its API, not a snippet.
    expect(read.has(linkKey("https://github.com/spf13/cobra"))).toBe(true);
  });
});

describe("checking the 出处 of a reply (ADR 0116)", () => {
  const reply = [
    "字节大约 15 万人",
    "",
    "出处：",
    "- ByteDance - Wikipedia https://en.wikipedia.org/wiki/ByteDance",
    "- 某报道 https://made.up/news",
  ].join("\n");

  it("takes out a source no tool showed and keeps the rest", () => {
    const checked = checkSources(reply, seen("https://en.wikipedia.org/wiki/ByteDance"));
    expect(checked.dropped).toEqual(["https://made.up/news"]);
    // One source left goes on the 出处 line itself.
    expect(checked.text).toBe(
      [
        "字节大约 15 万人",
        "",
        "出处：ByteDance - Wikipedia https://en.wikipedia.org/wiki/ByteDance",
      ].join("\n"),
    );
  });

  it("puts a single source on the 出处 line", () => {
    const one = "YU7 23.35 万起\n\n出处：\n- YU7 - 小米汽车 https://www.xiaomiev.com/yu7";
    expect(checkSources(one, seen("https://www.xiaomiev.com/yu7"))).toEqual({
      text: "YU7 23.35 万起\n\n出处：YU7 - 小米汽车 https://www.xiaomiev.com/yu7",
      dropped: [],
      unread: [],
    });
  });

  it("says the answer came from memory when every source was made up", () => {
    const checked = checkSources(reply, seen());
    expect(checked.text).toBe(["字节大约 15 万人", "", `出处：${SOURCES_UNSEEN}`].join("\n"));
  });

  it("notes a source the Herder knows only from a search result", () => {
    const listed: SeenLinks = {
      read: keys(["https://en.wikipedia.org/wiki/ByteDance"]),
      listed: keys(["https://made.up/news"]),
    };
    const checked = checkSources(reply, listed);
    expect(checked.dropped).toEqual([]);
    expect(checked.unread).toEqual(["https://made.up/news"]);
    expect(checked.text.split("\n").at(-1)).toBe(`- 某报道 https://made.up/news ${SOURCES_UNREAD}`);
    // The note is added once.
    expect(checkSources(checked.text, listed).text).toBe(checked.text);
  });

  it("leaves sources without links, and text outside the 出处, as they are", () => {
    for (const text of [
      "选 Go 吧\n\n出处：没查，凭我知道的",
      "现价 400 港元\n\n出处：腾讯自选股",
      "参考 https://made.up/x 这个说法\n\n出处：你说过",
      "没有出处这回事",
    ]) {
      expect(checkSources(text, seen())).toEqual({ text, dropped: [], unread: [] });
    }
  });

  it("checks a link on the 出处 line itself, and skips code", () => {
    expect(checkSources("答\n\n出处：https://made.up/x", seen()).text).toBe(
      `答\n\n出处：${SOURCES_UNSEEN}`,
    );
    const code = "```\n出处：https://made.up/x\n```";
    expect(checkSources(code, seen()).text).toBe(code);
  });
});

describe("pages that only collect what others wrote (ADR 0116)", () => {
  it("knows the reposts by site and path, and leaves the rest of the site alone", () => {
    for (const link of [
      "https://word.baidu.com/view/0053dcaf5cf5f61fb7360b4c2e3f5727a4e92470.html",
      "https://kuku.baidu.com/landing/tscp_doc/74af610adfcf0741118bf4204fc3b0d4",
      "https://wenku.baidu.com/view/abc.html",
      "https://zhidao.baidu.com/question/123.html",
      "https://aiqicha.baidu.com/details/ugknowledge?id=be63b17ae5be32a18ecd653d1a15ecb9",
      "https://www.doc88.com/p-123.html",
      "https://max.book118.com/html/2024/0101/1.shtm",
    ]) {
      expect(isRepost(link), link).toBe(true);
    }
    for (const link of [
      "https://aiqicha.baidu.com/company_detail_29453261288626",
      "https://www.baidu.com/s?wd=iphone",
      "https://baike.baidu.com/item/iPhone",
      "https://news.qq.com/rain/a/20250910A00RXL00",
      "https://notdoc88.com/x",
      "not a link",
    ]) {
      expect(isRepost(link), link).toBe(false);
    }
  });

  it("puts them after the other search results, marked", () => {
    const results = [
      {
        title: "iphone17pro上市价格一览表",
        url: "https://aiqicha.baidu.com/details/ugknowledge?id=1",
        snippet: "",
      },
      { title: "腾讯新闻", url: "https://news.qq.com/rain/a/1", snippet: "" },
      { title: "百度文库", url: "https://word.baidu.com/view/1.html", snippet: "" },
      { title: "新浪", url: "https://www.sina.cn/gc/article/1.html", snippet: "" },
    ];
    expect(repostsLast(results).map((r) => r.title)).toEqual([
      "腾讯新闻",
      "新浪",
      `iphone17pro上市价格一览表${REPOST_NOTE}`,
      `百度文库${REPOST_NOTE}`,
    ]);
  });
});

describe("a page the 出处 names is not also a link card (ADR 0116)", () => {
  const card = (url: string) =>
    `{"type":"link","url":"${url}","title":"新一代 SU7 - 小米汽车","meta":"21.99 万起"}`;
  const fence = (...items: string[]) => `\`\`\`herd-ui\n{"items":[${items.join(",")}]}\n\`\`\``;

  it("takes the card out, and the block when nothing is left", () => {
    const reply = [
      "小米 SU7 现在 21.99 万起",
      "",
      fence(card("https://www.xiaomiev.com/su7")),
      "",
      "出处：新一代 SU7 - 小米汽车 https://www.xiaomiev.com/su7",
    ].join("\n");
    expect(withoutSourceCards(reply)).toBe(
      "小米 SU7 现在 21.99 万起\n\n出处：新一代 SU7 - 小米汽车 https://www.xiaomiev.com/su7",
    );
  });

  it("keeps the other items and cards for pages the 出处 does not name", () => {
    const table = '{"type":"table","columns":["车","价"],"rows":[["SU7","21.99 万"]]}';
    const reply = [
      "两款都看了",
      fence(table, card("https://www.xiaomiev.com/su7"), card("https://www.xiaomiev.com/yu7")),
      "出处：",
      "- 小米汽车 https://xiaomiev.com/su7/",
    ].join("\n");
    const out = withoutSourceCards(reply);
    expect(out).toContain('"type":"table"');
    expect(out).toContain("https://www.xiaomiev.com/yu7");
    expect(out).not.toContain('"url":"https://www.xiaomiev.com/su7"');
    expect(out.endsWith("- 小米汽车 https://xiaomiev.com/su7/")).toBe(true);
  });

  it("leaves a reply without a 出处 or without a matching card as it is", () => {
    const withCard = `看这个\n\n${fence(card("https://www.xiaomiev.com/su7"))}`;
    expect(withoutSourceCards(withCard)).toBe(withCard);
    const other = `${withCard}\n\n出处：腾讯新闻 https://news.qq.com/a/1`;
    expect(withoutSourceCards(other)).toBe(other);
  });
});
