// Setup, QR-login, key management, and plugin security-consent modals used across 应用连接.

import type { DanjuanView, LarkView, PluginPreview, SocialView } from "@agentherd/host/api";
import { Loader2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { Button, Field, inputClass } from "../../components/ui";
import { type LarkArea, larkGrantLanded } from "../../connections";
import { call, errorText, host, useApp } from "../../store";

const COMPOSIO_KEYS_URL = "https://platform.composio.dev/";

/** Risk notice (first time only) -> QR code modal for 小红书 / 知乎. Auto-closes when ready. */
export function SocialConnectModal({
  social,
  onClose,
}: {
  social: SocialView;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<"notice" | "preparing" | "code" | "failed">(
    social.accepted ? "preparing" : "notice",
  );
  const [ticked, setTicked] = useState(false);
  const [image, setImage] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const started = useRef(false);

  const connect = useCallback(async () => {
    setPhase("preparing");
    setProblem(undefined);
    if (!social.enabled || social.state === "failed") {
      const next = await call((h) => h.enableSocial(social.platform, true));
      if (next === undefined) {
        setPhase("failed");
        return;
      }
      useApp.setState({ socials: next });
      const now = next.find((s) => s.platform === social.platform);
      if (now?.state === "failed") {
        setProblem(now.problem);
        setPhase("failed");
        return;
      }
      if (now?.state === "ready") return;
    }
    const result = await call((h) => h.socialLoginCode(social.platform));
    if (result === undefined) {
      setPhase("failed");
      return;
    }
    if (result.signedIn) {
      const next = await call((h) => h.socials());
      if (next !== undefined) useApp.setState({ socials: next });
      return;
    }
    setImage(result.image);
    setPhase("code");
  }, [social.enabled, social.state, social.platform]);

  useEffect(() => {
    if (phase === "preparing" && !started.current) {
      started.current = true;
      void connect();
    }
  }, [phase, connect]);

  useEffect(() => {
    if (social.state === "ready" && phase !== "notice") onClose();
  }, [social.state, phase, onClose]);

  if (phase === "notice") {
    return (
      <Modal
        title={`连接${social.name}`}
        onClose={onClose}
        footer={
          <>
            <Button onClick={onClose}>取消</Button>
            <Button
              variant="primary"
              disabled={!ticked}
              onClick={() => {
                started.current = true;
                void connect();
              }}
            >
              继续连接
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="text-ink-2 text-md leading-6">
            AgentHerd 通过模拟浏览器操作，用你自己的账号访问{social.name}。
            这不是平台的官方接口：平台可能认为是自动化行为，导致限流、要求验证甚至封号，后果由你自己承担。
            AgentHerd 会尽量降低频率（每 20
            分钟左右看一次通知），发帖、评论、回复、点赞每次都会先问你，除非你开任务时说过可以。
            登录信息只保存在这台电脑上。担心的话建议先用小号。
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-ink text-md">
            <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
            我已了解风险
          </label>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={`连接${social.name}`} onClose={onClose}>
      <div className="flex min-h-64 flex-col items-center justify-center gap-3 pb-2">
        {phase === "preparing" && (
          <>
            <Loader2 size={20} className="animate-spin text-ink-muted" />
            <p className="text-ink-muted text-md">正在打开{social.name}登录，第一次要多等一会…</p>
          </>
        )}
        {phase === "code" && (
          <>
            <img
              src={image}
              alt={`${social.name}登录二维码`}
              className="h-52 w-52 rounded-lg border border-line bg-white object-contain p-2"
            />
            <p className="text-ink-muted text-md">用{social.name} App 扫一扫，扫完这里会自己关掉</p>
          </>
        )}
        {phase === "failed" && (
          <>
            <p className="text-ink-2 text-md">没连上{problem ? `：${problem}` : ""}</p>
            <Button
              onClick={() => {
                started.current = true;
                void connect();
              }}
            >
              再试一次
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}

/**
 * QR authorization modal for 飞书 (lark-cli). Auto-closes once lark becomes ready. With `grant`, it
 * asks only for those areas on top of the current sign-in (no sign-out) and closes once one lands.
 */
export function LarkConnectModal({
  lark,
  grant,
  onClose,
}: {
  lark: LarkView;
  grant?: readonly LarkArea[];
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<"preparing" | "code" | "failed">("preparing");
  const [login, setLogin] = useState<{ image: string; url: string } | undefined>();
  const started = useRef(false);
  const granting = grant !== undefined && grant.length > 0;
  const before = useRef(lark.granted);
  const domains = useRef(grant?.map((a) => a.domain) ?? []);

  const connect = useCallback(async () => {
    setPhase("preparing");
    const result = await call((h) =>
      domains.current.length > 0 ? h.grantLark(domains.current) : h.connectLark(),
    );
    if (result === undefined) {
      setPhase("failed");
      return;
    }
    setLogin(result);
    setPhase("code");
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void connect();
  }, [connect]);

  useEffect(() => {
    if (phase !== "code") return;
    if (granting ? larkGrantLanded(before.current, lark) : lark.state === "ready") onClose();
  }, [lark, granting, phase, onClose]);

  const title = granting ? `授权飞书${grant.map((a) => a.name).join("、")}` : "连接飞书";
  return (
    <Modal title={title} onClose={onClose}>
      <div className="flex min-h-64 flex-col items-center justify-center gap-3 pb-2">
        {phase === "preparing" && (
          <>
            <Loader2 size={20} className="animate-spin text-ink-muted" />
            <p className="text-ink-muted text-md">正在准备…</p>
          </>
        )}
        {phase === "code" && login !== undefined && (
          <>
            <img
              src={login.image}
              alt="飞书授权二维码"
              className="h-52 w-52 rounded-lg border border-line bg-white object-contain p-2"
            />
            <p className="text-ink-muted text-md">用飞书 App 扫码授权，扫完这里会自己关掉</p>
            <a
              href={login.url}
              target="_blank"
              rel="noreferrer"
              className="text-accent-text text-sm hover:underline"
            >
              或在浏览器打开
            </a>
          </>
        )}
        {phase === "failed" && (
          <>
            <p className="text-ink-2 text-md">
              {granting ? "没拿到授权" : "没连上"}
              {lark.problem ? `：${lark.problem}` : ""}
            </p>
            <Button onClick={() => void connect()}>再试一次</Button>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Read-only notice -> local isolated browser sign-in modal for 雪球基金. */
export function DanjuanConnectModal({
  danjuan,
  onClose,
}: {
  danjuan: DanjuanView;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<"notice" | "waiting" | "failed">(
    danjuan.accepted ? "waiting" : "notice",
  );
  const [ticked, setTicked] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const started = useRef(false);

  const startLogin = useCallback(async () => {
    setPhase("waiting");
    setProblem(undefined);
    try {
      const next = await host().connectDanjuan(true);
      useApp.setState({ danjuan: next });
      if (next.state === "failed") {
        setProblem(next.problem);
        setPhase("failed");
      }
    } catch (error) {
      setProblem(errorText(error));
      setPhase("failed");
    }
  }, []);

  useEffect(() => {
    if (phase === "waiting" && !started.current) {
      started.current = true;
      void startLogin();
    }
  }, [phase, startLogin]);

  useEffect(() => {
    if (danjuan.state === "ready" && phase !== "notice") onClose();
  }, [danjuan.state, phase, onClose]);

  const cancel = async () => {
    const next = await call((h) => h.cancelDanjuanLogin());
    if (next !== undefined) useApp.setState({ danjuan: next });
    onClose();
  };

  if (phase === "notice") {
    return (
      <Modal
        title="连接雪球基金"
        onClose={onClose}
        footer={
          <>
            <Button onClick={onClose}>取消</Button>
            <Button
              variant="primary"
              disabled={!ticked}
              onClick={() => {
                started.current = true;
                void startLogin();
              }}
            >
              打开登录窗口
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="text-ink-2 text-md leading-6">
            AgentHerd 会打开一个本机独立浏览器窗口访问雪球基金网页版（danjuanfunds.com）。
            账号登录态仅保存在你自己的电脑本地目录中；Agent
            只会调用只读接口查看你的基金持仓、累计收益与净值历史，绝不触碰申购、赎回或转账操作。
            注意这通过浏览器会话实现，不属于雪球官方 OpenAPI。
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-ink text-md">
            <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
            我已了解并仅用于只读查询
          </label>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title="连接雪球基金"
      onClose={() => void cancel()}
      footer={
        phase === "waiting" ? (
          <Button onClick={() => void cancel()}>取消</Button>
        ) : (
          <Button onClick={onClose}>关闭</Button>
        )
      }
    >
      <div className="flex min-h-48 flex-col items-center justify-center gap-3 pb-2 text-center">
        {phase === "waiting" && (
          <>
            <Loader2 size={22} className="animate-spin text-ink-muted" />
            <p className="text-ink text-md">已在独立浏览器窗口打开雪球基金登录页</p>
            <p className="text-ink-muted text-sm leading-6">
              请在弹出的窗口中完成短信验证码或密码登录；跳转到资产页后，窗口会自动收起并保存本机登录态。
            </p>
          </>
        )}
        {phase === "failed" && (
          <>
            <p className="text-danger-text text-md">没有连上{problem ? `：${problem}` : ""}</p>
            <Button
              variant="primary"
              onClick={() => {
                started.current = true;
                void startLogin();
              }}
            >
              再试一次
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Replace or delete the owner's Composio API key. */
export function ComposioKeyModal({ hasKey, onClose }: { hasKey: boolean; onClose: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const save = async (value: string) => {
    setBusy(true);
    setProblem(undefined);
    const view = await call((h) => h.setComposioKey(value));
    setBusy(false);
    if (view === undefined) return;
    useApp.setState({ apps: view });
    if (view.problem !== undefined) {
      setProblem(view.problem);
      return;
    }
    useApp.getState().toast(value === "" ? "已删除 Composio Key" : "Composio Key 已更新", "info");
    onClose();
  };

  return (
    <Modal
      title={hasKey ? "管理 Composio API Key" : "配置 Composio API Key"}
      description="用于连接 Notion、Gmail、GitHub 等云端 OAuth 应用；保存后不再明文显示"
      onClose={onClose}
      footer={
        <>
          {hasKey && (
            <Button variant="danger" disabled={busy} onClick={() => void save("")}>
              删除 Key
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={busy || key.trim() === ""}
            onClick={() => void save(key.trim())}
          >
            {busy ? "检查中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-ink-2 text-sm leading-relaxed">
          在{" "}
          <a
            href={COMPOSIO_KEYS_URL}
            target="_blank"
            rel="noreferrer"
            className="text-accent-text hover:underline"
          >
            platform.composio.dev
          </a>{" "}
          免费注册，进入 Settings → API Keys 复制 Key 粘贴到下方。
        </p>
        <input
          className={`${inputClass} font-mono`}
          type="password"
          autoComplete="new-password"
          name="composio-key-modal"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={hasKey ? "粘贴新的 Composio API Key 替换" : "粘贴你的 Composio API Key"}
          disabled={busy}
        />
        {problem !== undefined && <p className="text-danger-text text-sm">{problem}</p>}
      </div>
    </Modal>
  );
}

/** Install a Claude Code plugin or Gemini CLI extension from a GitHub URL. */
export function PluginLinkModal({
  looking,
  onLook,
  onClose,
}: {
  looking: boolean;
  onLook: (source: string) => void;
  onClose: () => void;
}) {
  const [link, setLink] = useState("");
  return (
    <Modal
      title="从 GitHub 链接添加插件"
      description="贴仓库或插件文件夹链接；先下载下来给你看它会运行什么，确认后才安装"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={looking || link.trim() === ""}
            onClick={() => onLook(link.trim())}
          >
            {looking ? "下载中…" : "下载并预览"}
          </Button>
        </>
      }
    >
      <Field label="链接" hint="比如 https://github.com/upstash/context7，或者 owner/repo/文件夹">
        <input
          className={`${inputClass} font-mono`}
          value={link}
          placeholder="https://github.com/owner/repo"
          onChange={(e) => setLink(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && link.trim() !== "" && !looking) onLook(link.trim());
          }}
        />
      </Field>
    </Modal>
  );
}

function ConsentPart({
  title,
  empty,
  children,
}: {
  title: string;
  empty: string;
  children: ReactNode[] | ReactNode;
}) {
  const list = Array.isArray(children) ? children : [children];
  return (
    <div className="space-y-1.5">
      <div className="font-medium text-ink-2 text-sm">{title}</div>
      {list.length === 0 && empty !== "" ? (
        <div className="text-ink-muted text-sm">{empty}</div>
      ) : (
        children
      )}
    </div>
  );
}

/** Pre-install security preview modal for Claude Code plugins / Gemini CLI extensions (ADR 0094). */
export function PluginConsentModal({
  preview: p,
  onInstalled,
  onClose,
}: {
  preview: PluginPreview;
  onInstalled: (pluginId: string | undefined) => void;
  onClose: () => void;
}) {
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const install = async () => {
    setBusy(true);
    const list = await call((h) => h.installPlugin(p.source, keys));
    setBusy(false);
    if (list !== undefined) {
      useApp.setState({ plugins: list });
      const created = list.find((item) => item.source === p.source || item.name === p.name);
      useApp.getState().toast(`已安装插件 ${p.name}`, "info");
      onInstalled(created?.id);
    }
  };

  return (
    <Modal
      wide
      title={`安装 ${p.name}${p.version === undefined ? "" : ` ${p.version}`}`}
      description={
        <>
          {p.author === undefined ? "" : `${p.author} · `}
          {p.format === "gemini" ? "Gemini CLI 扩展" : "Claude Code 插件"}
          {p.link !== "" && (
            <>
              {" · "}
              <a
                className="text-accent-text hover:underline"
                href={p.link}
                target="_blank"
                rel="noreferrer"
              >
                看源码
              </a>
            </>
          )}
        </>
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void install()}>
            {busy ? "安装中…" : p.installedId === undefined ? "确认安装" : "重新安装"}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-md">
        {p.description !== "" && <p className="text-ink-2">{p.description}</p>}
        <div className="rounded-md bg-warning-soft px-3 py-2 text-sm text-warning-text">
          插件来自第三方，代码会在这台电脑上运行。装之前看一下它会运行什么；任务用它会改东西的工具时，还会先问你。
        </div>
        <ConsentPart title="会运行" empty="没有工具服务">
          {p.servers.map((s) => (
            <div key={s.name} className="space-y-0.5">
              <div className="text-ink-2 text-sm">
                {s.name} · {s.kind === "stdio" ? "在这台电脑上运行" : "连到网上的服务"}
              </div>
              <code className="block break-all rounded bg-control-hover px-2 py-1 text-xs">
                {s.run}
              </code>
            </div>
          ))}
        </ConsentPart>
        <ConsentPart title="技能" empty="没有技能">
          {p.skills.map((s) => (
            <div key={s.name} className="text-sm">
              <span className="font-medium text-ink">{s.name}</span>
              {s.description !== "" && <span className="text-ink-2"> · {s.description}</span>}
            </div>
          ))}
        </ConsentPart>
        {p.keys.length > 0 && (
          <ConsentPart title="要的 Key" empty="">
            {p.keys.map((k) => (
              <Field
                key={k}
                label={k}
                hint="存在本机的密钥文件里，只给这个插件用；现在不填也行，以后在插件里补"
              >
                <input
                  className={inputClass}
                  type="password"
                  value={keys[k] ?? ""}
                  placeholder="粘贴 Key"
                  onChange={(e) => setKeys({ ...keys, [k]: e.target.value })}
                />
              </Field>
            ))}
          </ConsentPart>
        )}
        {(p.ignored.length > 0 || p.problems.length > 0) && (
          <ConsentPart title="AgentHerd 用不上的部分" empty="">
            {[...p.ignored, ...p.problems].map((t) => (
              <div key={t} className="text-ink-2 text-sm">
                · {t}
              </div>
            ))}
          </ConsentPart>
        )}
      </div>
    </Modal>
  );
}
