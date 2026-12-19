// One model service: its models (with a per-model test), key or sign-in (ADR 0068), a test of
// the whole service, edit and delete actions.

import type { SubscriptionView } from "@agentherd/host/api";
import { CheckCircle2, Loader2, Pencil, Play, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { devOpen } from "../dev-bridge";
import { type ModelOutcome, type TestLine, testLine } from "../service-test";
import { applyModels, call, errorText, host, type ServiceView, useApp } from "../store";
import { providerName } from "./labels";
import { Modal } from "./Modal";
import { ModelPanes } from "./ModelPanes";
import { ProbeButton, useModelProbe } from "./ModelProbe";
import { FieldNote, SmallField } from "./ServiceForm";
import { SubscriptionDialog } from "./SubscriptionDialog";
import { Badge, Button, Dot, Group, IconTile, inputClass } from "./ui";

type TestResult =
  | { state: "running" }
  | { state: "ok"; text: string }
  | { state: "error"; text: string };

interface ServiceTest {
  line: TestLine;
  at: Date;
}

/** The last test of each service while the window is open, so leaving the page keeps it. */
const lastTests = new Map<string, ServiceTest>();

async function testOne(serviceId: string, model: string): Promise<ModelOutcome> {
  try {
    return { model, test: await host().testModel({ serviceId, model }) };
  } catch (error) {
    return { model, test: { ok: false, message: errorText(error) } };
  }
}

function clock(at: Date): string {
  return at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** `testSignal` going up (全部测试 on the list) starts the same test as the card's button. */
export function ServiceCard({
  service,
  testSignal = 0,
}: {
  service: ServiceView;
  testSignal?: number;
}) {
  const [editing, setEditing] = useState(() => devOpen() === `edit-${service.id}`);
  const [armedDelete, setArmedDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [test, setTest] = useState<ServiceTest | "running" | undefined>(() =>
    lastTests.get(service.id),
  );
  const subscription = service.auth === "subscription";

  const runTest = async () => {
    if (test === "running" || service.models.length === 0) return;
    setTest("running");
    const outcomes = await Promise.all(service.models.map((m) => testOne(service.id, m)));
    const done = { line: testLine(outcomes), at: new Date() };
    lastTests.set(service.id, done);
    setTest(done);
  };
  const runRef = useRef(runTest);
  runRef.current = runTest;
  useEffect(() => {
    if (testSignal > 0) void runRef.current();
  }, [testSignal]);

  const remove = async () => {
    setBusy(true);
    applyModels(await call((h) => h.removeService(service.id)));
    setBusy(false);
    setArmedDelete(false);
  };

  const where =
    service.kind === "builtin" ? providerName(service.provider ?? "") : (service.baseUrl ?? "");

  return (
    <>
      <Group>
        <div className="flex min-h-14 items-center gap-3 px-4 py-2.5">
          <IconTile tone={service.kind === "builtin" ? "blue" : "gray"}>
            <span className="font-semibold text-sm">{service.name.slice(0, 1).toUpperCase()}</span>
          </IconTile>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate font-medium text-ink">{service.name}</h3>
              <Badge tone={subscription ? "blue" : "gray"}>
                {subscription
                  ? "订阅登录"
                  : service.kind === "builtin"
                    ? "内置服务商"
                    : service.api === "anthropic-messages"
                      ? "Anthropic 兼容"
                      : "OpenAI 兼容"}
              </Badge>
            </div>
            <div className="selectable mt-0.5 flex min-w-0 items-center gap-1.5 text-ink-muted text-sm">
              <span className="truncate">{where}</span>
              <span className="text-ink-dim">·</span>
              <span className="shrink-0">{service.models.length} 个模型</span>
              <span className="text-ink-dim">·</span>
              {test === "running" ? (
                <span className="flex shrink-0 items-center gap-1">
                  <Loader2 size={12} className="animate-spin" />
                  测试中…
                </span>
              ) : test !== undefined ? (
                <span
                  className="flex min-w-0 items-center gap-1"
                  title={`${test.line.detail}\n测试于 ${clock(test.at)}`}
                >
                  <Dot tone={test.line.tone} />
                  <span className="truncate">{test.line.text}</span>
                </span>
              ) : (
                <span className="flex shrink-0 items-center gap-1">
                  {/* A saved key says nothing about whether the service answers: gray until tested. */}
                  <Dot tone={service.hasKey ? "gray" : "amber"} />
                  {subscription
                    ? service.hasKey
                      ? "已登录"
                      : "未登录"
                    : service.hasKey
                      ? "Key 已保存"
                      : "Key 未保存"}
                </span>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {armedDelete ? (
              <>
                <Button variant="danger" onClick={remove} disabled={busy}>
                  确定删除
                </Button>
                <Button variant="ghost" onClick={() => setArmedDelete(false)}>
                  取消
                </Button>
              </>
            ) : (
              <>
                {subscription && (
                  <Button variant="ghost" onClick={() => setSigningIn(true)}>
                    {service.hasKey ? "重新登录" : "登录"}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  onClick={() => void runTest()}
                  disabled={test === "running" || service.models.length === 0}
                  title="用保存的 Key 或登录，给每个模型发一句话，看能不能回"
                >
                  测试
                </Button>
                <Button variant="ghost" onClick={() => setEditing(true)}>
                  编辑
                </Button>
                <Button variant="ghost" onClick={() => setArmedDelete(true)}>
                  删除
                </Button>
              </>
            )}
          </div>
        </div>
      </Group>
      {editing && <EditModelsDialog service={service} onClose={() => setEditing(false)} />}
      {signingIn && (
        <SubscriptionDialog
          again={{ provider: service.provider ?? "", serviceId: service.id }}
          onClose={() => setSigningIn(false)}
        />
      )}
    </>
  );
}

/** Tests one model with the saved key and shows the result inline. */
function TestModel({ serviceId, model }: { serviceId: string; model: string }) {
  const [result, setResult] = useState<TestResult | null>(null);
  const run = async () => {
    setResult({ state: "running" });
    try {
      const r = await host().testModel({ serviceId, model });
      setResult(r.ok ? { state: "ok", text: r.reply } : { state: "error", text: r.message });
    } catch (error) {
      setResult({ state: "error", text: errorText(error) });
    }
  };
  return (
    <>
      {result?.state === "ok" && (
        <span
          className="flex min-w-0 items-center gap-1 text-sm text-success-text"
          title={result.text}
        >
          <CheckCircle2 size={13} className="shrink-0" />
          可用
        </span>
      )}
      {result?.state === "error" && (
        <span
          className="flex min-w-0 items-center gap-1 text-danger-text text-sm"
          title={result.text}
        >
          <XCircle size={13} className="shrink-0" />
          <span className="max-w-48 truncate">{result.text}</span>
        </span>
      )}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => void run()}
        disabled={result?.state === "running"}
      >
        {result?.state === "running" ? (
          <Loader2 size={12} className="animate-spin" />
        ) : (
          <Play size={12} />
        )}
        测试
      </Button>
    </>
  );
}

/**
 * The service name in the edit dialog's title. A click turns it into a text field; Enter or
 * leaving the field keeps the text, Escape puts the previous name back. 保存 saves it.
 */
function EditableName({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (name: string) => void;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [before, setBefore] = useState(value);
  if (editing) {
    return (
      <input
        autoFocus
        aria-label="名称"
        className={`${inputClass} h-7 w-64 font-normal`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={(e) => e.target.select()}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter") setEditing(false);
          if (e.key === "Escape") {
            // Only this field: the dialog closes on Escape too.
            e.stopPropagation();
            onChange(before);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      title="点击修改名称"
      disabled={disabled}
      onClick={() => {
        setBefore(value);
        setEditing(true);
      }}
      className="group flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 hover:bg-hover"
    >
      <span className="truncate">{value.trim() === "" ? "未命名" : value}</span>
      <Pencil
        size={13}
        className="shrink-0 text-ink-dim opacity-60 group-hover:text-ink-muted group-hover:opacity-100"
      />
    </button>
  );
}

/** Edits a saved service: its name, key and models, in the same form as adding one. */
function EditModelsDialog({ service, onClose }: { service: ServiceView; onClose: () => void }) {
  const providers = useApp((s) => s.providers);
  const subscription = service.auth === "subscription";
  const [subs, setSubs] = useState<SubscriptionView[]>([]);
  useEffect(() => {
    if (subscription)
      void call((h) => Promise.resolve(h.subscriptions())).then((v) => setSubs(v ?? []));
  }, [subscription]);
  const catalog = subscription
    ? (subs.find((p) => p.provider === service.provider)?.models ?? [])
    : service.kind === "builtin"
      ? (providers.find((p) => p.provider === service.provider)?.models ?? [])
      : [];
  const [picked, setPicked] = useState<string[]>(service.models);
  const [name, setName] = useState(service.name);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const probe = useModelProbe();
  const custom = service.kind === "openai-compatible";
  // 探测模型 may find the list under <address>/v1; saving then fixes the address too.
  const [baseUrl, setBaseUrl] = useState(service.baseUrl);
  const problem =
    name.trim() === "" ? "名称不能为空" : picked.length === 0 ? "至少选一个模型" : null;

  const save = async () => {
    setSaving(true);
    const { hasKey: _hasKey, ...plain } = service;
    // An empty key keeps the saved key.
    const result = await call((h) =>
      h.putService(
        {
          ...plain,
          name: name.trim(),
          models: picked,
          ...(custom && baseUrl !== undefined ? { baseUrl } : {}),
        },
        key === "" ? undefined : key,
      ),
    );
    setSaving(false);
    if (result !== undefined) {
      applyModels(result);
      onClose();
    }
  };

  return (
    <Modal
      size="large"
      title={
        <span className="flex min-w-0 items-center gap-1">
          <span className="shrink-0">编辑</span>
          <EditableName value={name} onChange={setName} disabled={saving} />
        </span>
      }
      description={
        <span className="font-mono">
          {service.kind === "builtin" ? providerName(service.provider ?? "") : baseUrl}
        </span>
      }
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => void save()}
            disabled={saving || problem !== null}
            title={problem ?? undefined}
          >
            {saving && <Loader2 size={14} className="animate-spin" />}保存
          </Button>
        </>
      }
    >
      <div className={subscription ? "hidden" : "shrink-0"}>
        <SmallField label="API Key">
          <input
            type="password"
            autoComplete="off"
            className={`${inputClass} font-mono`}
            placeholder={service.hasKey ? "已保存，留空不修改" : "sk-…（留空则不保存 Key）"}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </SmallField>
      </div>
      <FieldNote
        error={probe.error}
        hint={
          probe.note ??
          (subscription
            ? "用登录的账号。去掉的模型如果正被使用，对应用途会被清空。"
            : "「测试」用已保存的 Key。去掉的模型如果正被使用，对应用途会被清空。")
        }
      />
      <ModelPanes
        options={custom ? probe.models : catalog}
        selected={picked}
        onChange={setPicked}
        disabled={saving}
        rowExtra={(id) => <TestModel serviceId={service.id} model={id} />}
        headerAction={
          custom ? (
            <ProbeButton
              running={probe.running}
              disabled={saving}
              title="从服务的 /models 接口读取模型列表；Key 留空时用已保存的"
              onClick={async () => {
                const r = await probe.probe({
                  serviceId: service.id,
                  ...(key.trim() === "" ? {} : { key: key.trim() }),
                });
                if (r?.ok === true && r.baseUrl !== undefined) setBaseUrl(r.baseUrl);
              }}
            />
          ) : undefined
        }
      />
    </Modal>
  );
}
