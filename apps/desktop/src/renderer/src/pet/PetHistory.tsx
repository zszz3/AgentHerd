import type {
  HerderConversationHit,
  PetConversationView,
  PetLine,
  RemoteHost,
} from "@agentherd/host/api";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { petErrorText } from "./pet-state";

export interface DraftQuote {
  conversationId: string;
  id: number;
  preview: string;
}

function quoteOf(conversationId: string, line: PetLine): DraftQuote {
  const text = line.text.trim().replace(/\s+/g, " ");
  return {
    conversationId,
    id: line.id,
    preview: text.length > 150 ? `${text.slice(0, 150)}…` : text,
  };
}

const HISTORY_DATE = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function dateOf(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? "" : HISTORY_DATE.format(time);
}

/** The archive stays in the pet; selecting a hit never changes the active conversation. */
export function PetHistory({
  host,
  onClose,
  onQuote,
}: {
  host: Pick<RemoteHost, "petSearchHistory" | "petConversation">;
  onClose: () => void;
  onQuote: (quote: DraftQuote) => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<HerderConversationHit[]>();
  const [selection, setSelection] = useState<{
    hitId: number;
    focusId: number;
    conversation: PetConversationView;
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const searchInput = useRef<HTMLInputElement>(null);
  const match = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (selection === undefined) {
      top.current?.parentElement?.scrollTo(0, 0);
      searchInput.current?.focus({ preventScroll: true });
    } else {
      match.current?.focus({ preventScroll: true });
      match.current?.scrollIntoView({ block: "start" });
    }
  }, [selection]);

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const text = query.trim();
    if (text === "" || loading) return;
    setLoading(true);
    setError(undefined);
    setHits(undefined);
    try {
      setHits(await host.petSearchHistory(text));
    } catch (error) {
      setError(petErrorText(error));
    } finally {
      setLoading(false);
    }
  };

  const showHit = async (hit: HerderConversationHit) => {
    if (loading) return;
    setLoading(true);
    setError(undefined);
    try {
      const conversation = await host.petConversation(hit.conversationId, hit.id);
      setSelection({ hitId: hit.id, focusId: hit.id, conversation });
    } catch (error) {
      setError(petErrorText(error));
    } finally {
      setLoading(false);
    }
  };

  const page = async (direction: "earlier" | "later") => {
    if (selection === undefined || loading) return;
    const { conversation, hitId } = selection;
    const earlier = direction === "earlier";
    const anchor = (earlier ? conversation.lines[0] : conversation.lines.at(-1))?.id;
    if (anchor === undefined) return;
    setLoading(true);
    setError(undefined);
    try {
      const next = await host.petConversation(conversation.id, anchor);
      const firstAdded = next.lines.find((line) => (earlier ? line.id < anchor : line.id > anchor));
      if (firstAdded === undefined) {
        setSelection({
          ...selection,
          conversation: earlier
            ? { ...conversation, hasEarlier: false }
            : { ...conversation, hasLater: false },
        });
        return;
      }
      setSelection({ hitId, focusId: firstAdded.id, conversation: next });
    } catch (error) {
      setError(petErrorText(error));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="pet-history" ref={top}>
      <div className="pet-history-head">
        {selection === undefined ? (
          <form className="pet-history-form" onSubmit={(event) => void search(event)}>
            <input
              ref={searchInput}
              type="search"
              className="pet-input"
              aria-label="搜索历史对话关键词"
              placeholder="输入关键词…"
              value={query}
              maxLength={160}
              readOnly={loading}
              onChange={(event) => setQuery(event.target.value)}
            />
            <button
              type="submit"
              className="pet-history-action"
              disabled={loading || !query.trim()}
            >
              搜索
            </button>
          </form>
        ) : (
          <>
            <button
              type="button"
              className="pet-history-action"
              disabled={loading}
              onClick={() => setSelection(undefined)}
            >
              ← 搜索结果
            </button>
            <b className="pet-history-title" title={selection.conversation.title}>
              {selection.conversation.title}
            </b>
          </>
        )}
        <button type="button" className="pet-history-action" onClick={onClose}>
          返回对话
        </button>
      </div>
      {error !== undefined && (
        <p className="pet-history-status" role="alert">
          {error}
        </p>
      )}
      {loading && (
        <p className="pet-history-status" role="status">
          正在读取历史…
        </p>
      )}
      {selection === undefined ? (
        hits?.length === 0 ? (
          <p className="pet-history-status" role="status">
            没有找到匹配的消息。
          </p>
        ) : (
          hits?.map((hit) => (
            <button
              key={`${hit.conversationId}:${hit.id}`}
              className="pet-history-result"
              type="button"
              disabled={loading}
              onClick={() => void showHit(hit)}
            >
              <span className="pet-history-meta">
                <b>{hit.title}</b>
                <time dateTime={hit.at}>{dateOf(hit.at)}</time>
              </span>
              <span className="pet-history-preview">{hit.preview}</span>
            </button>
          ))
        )
      ) : (
        <>
          {selection.conversation.hasEarlier && (
            <button
              type="button"
              className="pet-history-action pet-history-page"
              disabled={loading}
              onClick={() => void page("earlier")}
            >
              查看更早消息
            </button>
          )}
          {selection.conversation.lines.map((line) => {
            const hit = line.id === selection.hitId;
            const focused = line.id === selection.focusId;
            const quotable = line.kind === "owner" || line.kind === "say";
            return (
              <div
                key={line.id}
                className={hit ? "pet-history-line pet-history-match" : "pet-history-line"}
                ref={focused ? match : undefined}
                tabIndex={focused ? -1 : undefined}
              >
                <div className="pet-history-meta">
                  <span>{line.kind === "owner" ? "你" : "主管"}</span>
                  <time dateTime={line.at}>{dateOf(line.at)}</time>
                </div>
                <div className="pet-history-message">{line.text}</div>
                {quotable && (
                  <button
                    type="button"
                    className="pet-history-action"
                    onClick={() => onQuote(quoteOf(selection.conversation.id, line))}
                  >
                    引用到当前对话
                  </button>
                )}
              </div>
            );
          })}
          {selection.conversation.hasLater && (
            <button
              type="button"
              className="pet-history-action pet-history-page"
              disabled={loading}
              onClick={() => void page("later")}
            >
              查看较新的消息
            </button>
          )}
        </>
      )}
    </div>
  );
}
