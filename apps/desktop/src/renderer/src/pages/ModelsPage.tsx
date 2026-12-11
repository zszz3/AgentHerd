// 模型: the Herder's model, the tiers tasks pick from (ADR 0028), and the list of model services
// with their keys (ADR 0021) or account sign-ins (ADR 0068), and the services other apps on this
// computer already hold (ADR 0107).

import { Activity, Boxes, KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import { AddServiceDialog } from "../components/AddServiceDialog";
import { FoundServices } from "../components/FoundServices";
import { ModelTiers } from "../components/ModelTiers";
import { RolePicker } from "../components/RolePicker";
import { ServiceCard } from "../components/ServiceCard";
import { SubscriptionDialog } from "../components/SubscriptionDialog";
import { Button, EmptyState, Group, Section } from "../components/ui";
import { devOpen } from "../dev-bridge";
import { useApp } from "../store";

/** The dialog a dev preview asks for (`?open=` with the fake bridge); none in the app. */
function previewAdd(): { provider?: string; models?: string[] } | null {
  const open = devOpen();
  if (open === "add-service") return {};
  if (open === "add-custom") return { provider: "custom" };
  if (open === "add-builtin")
    return {
      provider: "openrouter",
      models: [
        "anthropic/claude-sonnet-4.5",
        "openai/gpt-5",
        "qwen/qwen3-coder",
        "my-private-model",
      ],
    };
  return null;
}

/** The service list with an "添加服务" button; also used inside onboarding. */
export function ServiceList() {
  const services = useApp((s) => s.models?.services);
  const [preview] = useState(previewAdd);
  const [adding, setAdding] = useState(preview !== null);
  const [signingIn, setSigningIn] = useState(devOpen() === "subscription");
  // Goes up on 全部测试; every card then runs its own test.
  const [testSignal, setTestSignal] = useState(0);
  const list = [...(services ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const testAll = (
    <Button
      onClick={() => setTestSignal((n) => n + 1)}
      title="给每个服务的每个模型发一句话，看哪些能用"
    >
      <Activity size={14} /> 全部测试
    </Button>
  );
  const add = (
    <Button variant={list.length === 0 ? "primary" : "secondary"} onClick={() => setAdding(true)}>
      <Plus size={14} /> 添加服务
    </Button>
  );
  const login = (
    <Button onClick={() => setSigningIn(true)}>
      <KeyRound size={14} /> 用订阅登录
    </Button>
  );
  return (
    <Section
      title="模型服务"
      hint="Key 和登录凭据只保存在本机，保存后不再显示"
      actions={
        list.length > 0 ? (
          <>
            {testAll}
            {login}
            {add}
          </>
        ) : undefined
      }
    >
      {list.length === 0 ? (
        <Group>
          <EmptyState
            icon={<Boxes size={18} strokeWidth={1.75} />}
            title="还没有模型服务"
            text="添加一个服务商（比如 DeepSeek），或一个自定义服务（OpenAI 或 Anthropic 格式）；也可以用 ChatGPT、Copilot 等账号登录。"
            action={
              <div className="flex gap-2">
                {add}
                {login}
              </div>
            }
          />
        </Group>
      ) : (
        <div className="flex flex-col gap-3">
          {list.map((s) => (
            <ServiceCard key={s.id} service={s} testSignal={testSignal} />
          ))}
        </div>
      )}
      <FoundServices />
      {signingIn && <SubscriptionDialog onClose={() => setSigningIn(false)} />}
      {adding && (
        <AddServiceDialog
          onClose={() => setAdding(false)}
          initialProvider={preview?.provider}
          initialModels={preview?.models}
        />
      )}
    </Section>
  );
}

export function ModelsPage() {
  return (
    <div className="flex flex-col gap-7">
      <RolePicker />
      <ModelTiers />
      <ServiceList />
    </div>
  );
}
