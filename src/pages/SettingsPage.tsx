import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "react-router-dom";
import { Check, ChevronDown, Copy, Database, Eye, Globe, KeyRound, Loader2, Palette, Plug, Plus, RefreshCw, Save, Sparkles, Timer, Type, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import type { AiProvider, AppSettings, McpStatus } from "../lib/types";
import { useTheme, type Accent, type ThemeMode } from "../lib/theme";
import { Button, Chip, Field, Modal, Switch } from "../components/ui";
import { PaperSettings } from "../components/PaperSettings";
import { loadPaperStyle, savePaperStyle, type PaperStyle } from "../lib/paper";
import { MAX_TIMER_MINUTES, parseCustomMinutes } from "../lib/timer";
import { clearAttemptLocalState } from "../lib/attemptPosition";
import { sessionActions } from "../lib/session";

type Endpoint = "none" | AiProvider;

const ENDPOINTS: { value: Endpoint; label: string; base: string; model: string }[] = [
  { value: "none", label: "不用 AI", base: "", model: "" },
  { value: "deepseek", label: "DeepSeek", base: "https://api.deepseek.com", model: "deepseek-chat" },
  { value: "openai", label: "OpenAI 兼容", base: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { value: "anthropic", label: "Anthropic 兼容", base: "https://api.anthropic.com", model: "claude-sonnet-4-5" },
  { value: "ollama", label: "本地 Ollama", base: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
  { value: "dashscope", label: "阿里云百炼", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
];

const ACCENTS: { value: Accent; label: string }[] = [
  { value: "violet", label: "鸢尾" },
  { value: "teal", label: "青瓷" },
  { value: "amber", label: "琥珀" },
  { value: "rose", label: "胭脂" },
  { value: "slate", label: "青灰" },
];

const THEMES: { value: ThemeMode; label: string }[] = [
  { value: "light", label: "浅色" },
  { value: "white", label: "纯白" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
];

function endpointOf(base: string): Endpoint {
  const b = base.trim().toLowerCase();
  if (!b) return "none";
  if (b.includes("api.openai.com")) return "openai";
  if (b.includes("deepseek.com")) return "deepseek";
  if (b.includes("anthropic.com")) return "anthropic";
  if (b.includes("dashscope.aliyuncs.com")) return "dashscope";
  if (b.includes("127.0.0.1") || b.includes("localhost") || b.includes("0.0.0.0")) return "ollama";
  return "openai";
}

function isLocalEndpoint(base: string) {
  const b = base.trim().toLowerCase();
  return b.includes("127.0.0.1") || b.includes("localhost") || b.includes("0.0.0.0") || b.includes("::1");
}

/* Tauri invoke 可能抛字符串，也可能抛 Error。 */
function errText(e: unknown) {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : String(e);
  return raw.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

interface SettingsForm {
  apiKey: string;
  clearKey: boolean;
  hasKey: boolean;
  model: string;
  baseUrl: string;
  provider: AiProvider | "";
  visionModel: string;
  visionBaseUrl: string;
  thinkingOrganize: boolean;
  thinkingVision: boolean;
  thinkingExplain: boolean;
  prompt: string;
  presets: number[];
  defaultTimer: number;
}

/** 把已保存设置映射为可编辑表单；API Key 不落回输入框。 */
function formFromSettings(s: AppSettings): SettingsForm {
  return {
    apiKey: "",
    clearKey: false,
    hasKey: s.has_api_key,
    model: s.model ?? "",
    baseUrl: s.base_url ?? "",
    provider: s.provider ?? "",
    visionModel: s.vision_model ?? "",
    visionBaseUrl: s.vision_base_url ?? "",
    thinkingOrganize: s.thinking_organize ?? false,
    thinkingVision: s.thinking_vision ?? false,
    thinkingExplain: s.thinking_explain ?? false,
    prompt: s.custom_prompt ?? "",
    presets: (s.timer_presets ?? []).filter((m) => Number.isFinite(m) && m > 0 && m <= MAX_TIMER_MINUTES),
    defaultTimer: s.default_timer ?? 0,
  };
}

/** 仅比较需手动保存的 AI 字段；自动保存的计时预设不参与离开拦截。 */
function aiFormDirty(s: AppSettings | undefined, form: SettingsForm): boolean {
  if (!s) return false;
  return (
    form.apiKey.trim() !== "" ||
    form.clearKey ||
    form.model !== (s.model ?? "") ||
    form.baseUrl !== (s.base_url ?? "") ||
    form.provider !== (s.provider ?? "") ||
    form.visionModel !== (s.vision_model ?? "") ||
    form.visionBaseUrl !== (s.vision_base_url ?? "") ||
    form.thinkingOrganize !== (s.thinking_organize ?? false) ||
    form.thinkingVision !== (s.thinking_vision ?? false) ||
    form.thinkingExplain !== (s.thinking_explain ?? false) ||
    form.prompt !== (s.custom_prompt ?? "")
  );
}

export default function SettingsPage() {
  const { theme, accent, setAccent, setTheme } = useTheme();
  const q = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });
  const qc = useQueryClient();
  const [form, setForm] = useState<SettingsForm>({
    apiKey: "",
    clearKey: false,
    hasKey: false,
    model: "",
    baseUrl: "",
    provider: "" as AiProvider | "",
    visionModel: "",
    visionBaseUrl: "",
    thinkingOrganize: false,
    thinkingVision: false,
    thinkingExplain: false,
    prompt: "",
    presets: [] as number[],
    defaultTimer: 0,
  });
  const [endpoint, setEndpoint] = useState<Endpoint>("none");
  const [models, setModels] = useState<{ chat: string[]; vision: string[] }>({ chat: [], vision: [] });
  const [listing, setListing] = useState<"chat" | "vision" | null>(null);
  const [modelMenu, setModelMenu] = useState<"chat" | "vision" | null>(null);
  const [presetInput, setPresetInput] = useState("");
  const [presetAttempted, setPresetAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<"chat" | "vision" | null>(null);
  /* 仅限本次会话：记录刚测试通过的模型名，不落库。 */
  const [tested, setTested] = useState<{ chat: string | null; vision: string | null }>({ chat: null, vision: null });
  const [backing, setBacking] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [backups, setBackups] = useState<string[]>([]);
  const [backupsBusy, setBackupsBusy] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [backupPath, setBackupPath] = useState("");
  const [paper, setPaper] = useState<PaperStyle>(() => loadPaperStyle());
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  const [mcpEnabled, setMcpEnabled] = useState(false);
  const [mcpPort, setMcpPort] = useState("17890");
  const [mcpReadonly, setMcpReadonly] = useState(true);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpCopied, setMcpCopied] = useState("");
  const [aiError, setAiError] = useState("");
  const aiErrorRef = useRef("");
  const [mcpError, setMcpError] = useState("");
  const mcpErrorRef = useRef("");
  const [leaveError, setLeaveError] = useState("");
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const bypassGuardRef = useRef(false);
  const hydratedRef = useRef(false);
  const timerSavingRef = useRef(false);
  const timerPendingRef = useRef<{ presets: number[]; defaultTimer: number } | null>(null);
  const presetErrorId = useId();

  const aiDirty = aiFormDirty(q.data, form);
  const mcpDirty = mcp
    ? mcpEnabled !== mcp.enabled || mcpReadonly !== mcp.readonly || Number(mcpPort) !== mcp.port
    : mcpEnabled || !mcpReadonly || mcpPort !== "17890";
  const aiDirtyRef = useRef(aiDirty);
  aiDirtyRef.current = aiDirty;
  const mcpDirtyRef = useRef(mcpDirty);
  mcpDirtyRef.current = mcpDirty;
  const dirtyRef = useRef(aiDirty || mcpDirty);
  dirtyRef.current = aiDirty || mcpDirty;

  // 哈希路由下的页内跳转、侧栏链接与浏览器后退都先经过这里；同路径查询参数变化不拦截。
  const blocker = useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }: { currentLocation: { pathname: string }; nextLocation: { pathname: string } }) =>
        !bypassGuardRef.current && dirtyRef.current && nextLocation.pathname !== currentLocation.pathname,
      [],
    ),
  );

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current || bypassGuardRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  function syncMcp(status: McpStatus) {
    setMcp(status);
    setMcpEnabled(status.enabled);
    setMcpPort(String(status.port));
    setMcpReadonly(status.readonly);
  }

  useEffect(() => {
    if (!q.data) return;
    const fromSaved = formFromSettings(q.data);
    // 首次载入与恢复备份时完整同步；此后保存 AI 设置只刷新 AI 基线，不覆盖自动保存的计时预设。
    const preserveTimer = hydratedRef.current;
    hydratedRef.current = true;
    setForm((f) => (preserveTimer ? { ...fromSaved, presets: f.presets, defaultTimer: f.defaultTimer } : fromSaved));
    setEndpoint(q.data.provider || endpointOf(q.data.base_url ?? ""));
  }, [q.data]);

  /* 地址、模型或 Key 一改动，上一次的「已连接」就不再可信。 */
  useEffect(() => {
    setTested({ chat: null, vision: null });
  }, [
    form.baseUrl,
    form.model,
    form.visionBaseUrl,
    form.visionModel,
    form.apiKey,
    form.provider,
    form.thinkingOrganize,
    form.thinkingVision,
    form.thinkingExplain,
    endpoint,
  ]);
  useEffect(() => {
    let alive = true;
    api
      .mcpStatus()
      .then((status) => {
        if (!alive) return;
        syncMcp(status);
      })
      .catch(() => {
        /* 浏览器预览未实现 MCP 命令。 */
      });
    api.backupDir().then((dir) => { if (alive) setBackupPath(dir); }).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  function pickEndpoint(next: Endpoint) {
    setEndpoint(next);
    const preset = ENDPOINTS.find((e) => e.value === next)!;
    setModels({ chat: [], vision: [] });
    if (next === "none") {
      setForm((f) => ({ ...f, provider: "", model: "", baseUrl: "" }));
    } else {
      setForm((f) => ({ ...f, provider: next, baseUrl: preset.base, model: preset.model }));
    }
  }

  /* 表单里尚未保存的配置；视觉模型留空时沿用主配置。 */
  function aiConfig(kind: "chat" | "vision") {
    const visionBase = form.visionBaseUrl.trim();
    const baseUrl = kind === "vision" ? visionBase || form.baseUrl.trim() : form.baseUrl.trim();
    const provider = kind === "vision" && visionBase ? endpointOf(visionBase) : form.provider;
    return {
      baseUrl,
      model: kind === "vision" ? form.visionModel.trim() || form.model.trim() : form.model.trim(),
      provider: provider === "none" ? "" : provider,
      apiKey: form.apiKey.trim() || undefined,
      thinking: kind === "vision" ? form.thinkingVision : form.thinkingExplain,
    };
  }

  async function fetchModels(kind: "chat" | "vision") {
    const cfg = aiConfig(kind);
    if (!cfg.baseUrl) {
      toast.error("先填写 API 地址。");
      return;
    }
    if (listing !== null) return;
    setListing(kind);
    try {
      const list = await api.aiModels(cfg, kind);
      setModels((m) => ({ ...m, [kind]: list }));
      if (list.length) {
        setModelMenu(kind);
        toast.success("找到 " + list.length + " 个模型");
      } else toast.error("服务没有返回模型列表，可以直接手填模型名。");
    } catch (e) {
      toast.error("获取模型失败：" + errText(e), { duration: 10000 });
    } finally {
      setListing(null);
    }
  }

  async function saveAi(): Promise<boolean> {
    setBusy(true);
    aiErrorRef.current = "";
    setAiError("");
    try {
      const saved = await api.saveSettings({
        apiKey: form.apiKey,
        clearKey: form.clearKey,
        model: form.model,
        base_url: form.baseUrl,
        provider: form.provider,
        vision_model: form.visionModel,
        vision_base_url: form.visionBaseUrl,
        thinking: form.thinkingExplain,
        thinking_organize: form.thinkingOrganize,
        thinking_vision: form.thinkingVision,
        thinking_explain: form.thinkingExplain,
        custom_prompt: form.prompt,
      });
      setForm((f) => ({ ...f, apiKey: "", clearKey: false, hasKey: saved.has_api_key }));
      qc.setQueryData(["settings"], saved);
      toast.success("AI 设置已保存");
      return true;
    } catch (e) {
      const message = `保存失败：${errText(e)}`;
      aiErrorRef.current = message;
      setAiError(message);
      toast.error(message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  /* 用表单里尚未保存的配置直接测；空字段由后端回退到已保存设置，Key 只在这次请求里用。 */
  async function test(kind: "chat" | "vision") {
    const cfg = aiConfig(kind);
    const model = cfg.model;
    if (!cfg.baseUrl || !model) {
      toast.error(kind === "vision" ? "先填写视觉模型名（地址可留空，沿用主地址）。" : "先填写 API 地址和模型名。");
      return;
    }
    if (testing !== null) return;
    setTesting(kind);
    try {
      const r = await api.aiTest(cfg, kind);
      if (!r.ok) throw new Error(r.message || "连接测试没有通过。");
      const used = r.model || model;
      setTested((t) => (kind === "vision" ? { ...t, vision: used } : { ...t, chat: used }));
      const extra = r.message && !/^ok\b/i.test(r.message) ? r.message : undefined;
      toast.success(
        `${kind === "vision" ? "视觉模型" : "连接"}测试通过：${used} · ${r.elapsed_ms} ms`,
        extra ? { description: extra, duration: 6000 } : { duration: 6000 },
      );
    } catch (e) {
      toast.error(`连接失败：${errText(e)}`, { duration: 12000 });
    } finally {
      setTesting(null);
    }
  }

  function addPreset() {
    const parsed = parseCustomMinutes(presetInput);
    if (!parsed.ok) {
      setPresetAttempted(true);
      return;
    }
    const n = parsed.minutes;
    if (form.presets.includes(n)) {
      setPresetInput("");
      setPresetAttempted(false);
      return;
    }
    if (form.presets.length >= 8) {
      toast.error("最多保留 8 个预设。");
      return;
    }
    persistTimer([...form.presets, n].sort((a, b) => a - b), form.defaultTimer);
    setPresetInput("");
    setPresetAttempted(false);
  }

  function removePreset(n: number) {
    persistTimer(
      form.presets.filter((x) => x !== n),
      form.defaultTimer === n ? 0 : form.defaultTimer,
    );
  }

  function persistTimer(presets: number[], defaultTimer: number) {
    setForm((f) => ({ ...f, presets, defaultTimer }));
    timerPendingRef.current = { presets, defaultTimer };
    void flushTimer();
  }

  async function flushTimer() {
    if (timerSavingRef.current) return;
    const next = timerPendingRef.current;
    if (!next) return;
    timerPendingRef.current = null;
    timerSavingRef.current = true;
    try {
      await api.saveSettings({ timer_presets: next.presets, default_timer: next.defaultTimer });
    } catch (e) {
      toast.error(`计时设置保存失败：${errText(e)}`);
    } finally {
      timerSavingRef.current = false;
      if (timerPendingRef.current) void flushTimer();
    }
  }

  async function applyMcp(): Promise<boolean> {
    const port = Math.round(Number(mcpPort));
    if (!Number.isFinite(port) || port < 1024 || port > 65535) {
      const message = "MCP 端口需要是 1024~65535 之间的整数。";
      mcpErrorRef.current = message;
      setMcpError(message);
      toast.error(message);
      return false;
    }
    setMcpBusy(true);
    mcpErrorRef.current = "";
    setMcpError("");
    try {
      const status = await api.mcpConfigure({ enabled: mcpEnabled, port, readonly: mcpReadonly });
      // 返回了 lastError 说明新配置没有真正生效：不能把它当成已保存基线。
      if (status.lastError) throw new Error(status.lastError);
      syncMcp(status);
      toast.success(status.enabled ? "MCP 已启动：127.0.0.1:" + status.port : "MCP 已停止");
      return true;
    } catch (e) {
      const message = "MCP 操作失败：" + errText(e);
      mcpErrorRef.current = message;
      setMcpError(message);
      toast.error(message);
      return false;
    } finally {
      setMcpBusy(false);
    }
  }

  async function regenerateMcp() {
    if (!window.confirm("重置 Token？旧连接会立即失效。")) return;
    setMcpBusy(true);
    try {
      const status = await api.mcpRegenerateToken();
      syncMcp(status);
      toast.success("Token 已重新生成；旧连接会立即失效。");
    } catch (e) {
      toast.error("重新生成失败：" + errText(e));
    } finally {
      setMcpBusy(false);
    }
  }

  /** 放弃 AI 表单：恢复当前已保存基线，保留自动保存的计时字段。 */
  function resetAiToSaved() {
    const s = q.data;
    if (!s) return;
    const saved = formFromSettings(s);
    setForm((f) => ({ ...saved, presets: f.presets, defaultTimer: f.defaultTimer }));
    setEndpoint(s.provider || endpointOf(s.base_url ?? ""));
    setTested({ chat: null, vision: null });
    aiErrorRef.current = "";
    setAiError("");
  }

  function resetMcpToSaved() {
    if (mcp) {
      syncMcp(mcp);
    } else {
      setMcpEnabled(false);
      setMcpPort("17890");
      setMcpReadonly(true);
    }
    mcpErrorRef.current = "";
    setMcpError("");
  }

  function continueEditing() {
    if (leavingRef.current) return;
    setLeaveError("");
    if (blocker.state === "blocked") blocker.reset();
  }

  function discardAndLeave() {
    if (blocker.state !== "blocked" || leavingRef.current) return;
    if (aiDirtyRef.current) resetAiToSaved();
    if (mcpDirtyRef.current) resetMcpToSaved();
    setLeaveError("");
    bypassGuardRef.current = true;
    blocker.proceed();
  }

  async function saveAndLeave() {
    if (blocker.state !== "blocked" || leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    setLeaveError("");
    const needAi = aiDirtyRef.current;
    const needMcp = mcpDirtyRef.current;
    try {
      if (needAi && !(await saveAi())) {
        setLeaveError(aiErrorRef.current || "AI 设置保存失败，请继续编辑后重试。");
        return;
      }
      if (needMcp && !(await applyMcp())) {
        setLeaveError(mcpErrorRef.current || "MCP 设置保存失败，请继续编辑后重试。");
        return;
      }
      bypassGuardRef.current = true;
      blocker.proceed();
    } finally {
      leavingRef.current = false;
      setLeaving(false);
    }
  }

  function mcpConfigText() {
    if (!mcp) return "";
    return JSON.stringify(
      {
        mcpServers: {
          tokeru: {
            type: "http",
            url: mcp.url,
            headers: { Authorization: "Bearer " + mcp.token },
          },
        },
      },
      null,
      2,
    );
  }

  async function copyMcp(value: string, key: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMcpCopied(key);
      window.setTimeout(() => setMcpCopied((cur) => (cur === key ? "" : cur)), 1600);
    } catch {
      toast.error("复制失败，请手动选中复制。");
    }
  }

  async function backup() {
    setBacking(true);
    try {
      const msg = await api.backupNow();
      toast.success(msg ? `备份已保存：${msg}` : "备份已保存");
    } catch (e) {
      toast.error(`备份失败：${errText(e)}`);
    } finally {
      setBacking(false);
    }
  }

  async function openRestore() {
    setRestoreOpen(true);
    setBackupsBusy(true);
    try {
      setBackups(await api.listBackups());
    } catch (e) {
      toast.error(`读取备份失败：${errText(e)}`);
    } finally {
      setBackupsBusy(false);
    }
  }

  async function refreshAfterRestore() {
    try {
      const status = await api.mcpStatus();
      syncMcp(status);
    } catch {
      undefined;
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["sets"] }),
      qc.invalidateQueries({ queryKey: ["set"] }),
      qc.invalidateQueries({ queryKey: ["bank"] }),
      qc.invalidateQueries({ queryKey: ["tags"] }),
      qc.invalidateQueries({ queryKey: ["tagGroups"] }),
      qc.invalidateQueries({ queryKey: ["folders"] }),
      qc.invalidateQueries({ queryKey: ["records"] }),
      qc.invalidateQueries({ queryKey: ["attempt"] }),
      qc.invalidateQueries({ queryKey: ["mistakes"] }),
      qc.invalidateQueries({ queryKey: ["settings"] }),
    ]);
  }

  async function restore(name: string) {
    setRestoring(name);
    try {
      const result = await api.restoreBackup(name);
      // 恢复后旧练习/题目编号可能指向另一份数据：清掉续做位置、标记与跨页选择。
      clearAttemptLocalState();
      sessionActions.clearBank();
      sessionActions.clearReview();
      hydratedRef.current = false;
      setRestoreOpen(false);
      if (result?.missing_media?.length) {
        toast.warning(
          `已恢复备份，但缺少 ${result.missing_media.length} 个音频文件：${result.missing_media.slice(0, 5).join("、")}${result.missing_media.length > 5 ? " 等" : ""}。请把对应音频放回媒体目录。`,
          { duration: 12000 },
        );
      } else {
        toast.success(result?.restored_media ? `已恢复备份，并带回 ${result.restored_media} 个音频文件` : "已恢复备份");
      }
    } catch (e) {
      toast.error(`恢复失败，当前数据未改动：${errText(e)}`, { duration: 10000 });
    } finally {
      try {
        await refreshAfterRestore();
      } catch {
        undefined;
      } finally {
        setRestoring(null);
      }
    }
  }

  const aiOff = endpoint === "none";
  const local = isLocalEndpoint(form.baseUrl);
  const keyReady = form.hasKey || !!form.apiKey.trim();
  const canTest = !aiOff && !!form.baseUrl.trim() && !!form.model.trim() && (keyReady || local);
  const visionBase = form.visionBaseUrl.trim() || form.baseUrl.trim();
  const canTestVision = !aiOff && !!form.visionModel.trim() && !!visionBase && (keyReady || isLocalEndpoint(visionBase));
  const leaveOpen = blocker.state === "blocked";
  const dirtyAreas: string[] = [];
  if (aiDirty) dirtyAreas.push("AI 设置");
  if (mcpDirty) dirtyAreas.push("MCP 设置");
  const dirtySummary = dirtyAreas.length
    ? `你修改了 ${dirtyAreas.join("、")}，但还没有保存${mcpDirty ? "并应用" : ""}。离开后，未保存的更改会丢失。`
    : "还有未保存的更改。";
  const parsedPreset = parseCustomMinutes(presetInput);
  const presetError = !parsedPreset.ok && (presetInput !== "" || presetAttempted) ? parsedPreset.message : null;

  return (
    <main className="page page-narrow settings-page">
      <div className="page-head">
        <h1>设置</h1>
      </div>

      <section className="panel panel-pad">
        <div className="panel-head">
          <div className="panel-title">AI（可选）</div>
          {tested.chat ? (
            <span title={`本次会话测试通过：${tested.chat}`}>
              <Chip tone="ok"><Check size={12} /> 已连接</Chip>
            </span>
          ) : form.hasKey ? (
            <Chip tone="ok"><Check size={12} /> 已保存 Key</Chip>
          ) : aiOff ? (
            <Chip>未启用</Chip>
          ) : (
            <Chip tone="warn">待填 Key</Chip>
          )}
        </div>

        <div className="seg settings-seg" role="group" aria-label="AI 服务">
          {ENDPOINTS.map((e) => (
            <button key={e.value} type="button" data-on={endpoint === e.value} onClick={() => pickEndpoint(e.value)}>
              {e.label}
            </button>
          ))}
        </div>

        {!aiOff ? (
          <>
            <div className="form-grid settings-grid">
              <Field
                label={local ? "API Key（本地可留空）" : "API Key"}
                hint={form.hasKey ? "已保存；留空保持不变。" : local ? "本地端点通常不校验 Key。" : "只保存在本机。"}
              >
                <input
                  className="input"
                  type="password"
                  placeholder={form.hasKey ? "已保存；留空保持不变" : local ? "可留空" : "sk-…"}
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                  autoComplete="off"
                />
              </Field>
              <Field label="模型">
                <div className="model-field">
                  <div className="model-line">
                    <input
                      className="input"
                      value={form.model}
                      onChange={(e) => setForm({ ...form, model: e.target.value })}
                      onBlur={() => setTimeout(() => setModelMenu((m) => (m === "chat" ? null : m)), 120)}
                      spellCheck={false}
                    />
                    {models.chat.length ? (
                      <button type="button" className="model-toggle" onClick={() => setModelMenu((m) => (m === "chat" ? null : "chat"))} aria-label="选择模型">
                        <ChevronDown size={14} />
                      </button>
                    ) : null}
                  </div>
                  {modelMenu === "chat" && models.chat.length ? (
                    <div className="model-menu" onMouseDown={(e) => e.preventDefault()}>
                      {models.chat.map((m) => (
                        <button key={m} type="button" className="model-option" onClick={() => { setForm((f) => ({ ...f, model: m })); setModelMenu(null); }}>
                          {m}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="form-actions">
                  <Button size="sm" variant="ghost" onClick={() => void fetchModels("chat")} disabled={listing !== null}>
                    {listing === "chat" ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} 获取模型
                  </Button>
                </div>
              </Field>
              <Field label="API 地址" hint="填到 /v1 为止，末尾不用写 /chat/completions。">
                <input
                  className="input"
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                  placeholder="https://api.openai.com/v1"
                  spellCheck={false}
                />
              </Field>
              <Field label="多模态模型（自动分图）" hint="留空沿用上面的模型。">
                <div className="model-field">
                  <div className="model-line">
                    <input
                      className="input"
                      value={form.visionModel}
                      onChange={(e) => setForm({ ...form, visionModel: e.target.value })}
                      onBlur={() => setTimeout(() => setModelMenu((m) => (m === "vision" ? null : m)), 120)}
                      spellCheck={false}
                    />
                    {models.vision.length ? (
                      <button type="button" className="model-toggle" onClick={() => setModelMenu((m) => (m === "vision" ? null : "vision"))} aria-label="选择视觉模型">
                        <ChevronDown size={14} />
                      </button>
                    ) : null}
                  </div>
                  {modelMenu === "vision" && models.vision.length ? (
                    <div className="model-menu" onMouseDown={(e) => e.preventDefault()}>
                      {models.vision.map((m) => (
                        <button key={m} type="button" className="model-option" onClick={() => { setForm((f) => ({ ...f, visionModel: m })); setModelMenu(null); }}>
                          {m}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="form-actions">
                  <Button size="sm" variant="ghost" onClick={() => void fetchModels("vision")} disabled={listing !== null}>
                    {listing === "vision" ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} 获取模型
                  </Button>
                </div>
              </Field>
              <Field label="视觉 API 地址（可选）" hint="留空沿用主地址。">
                <input
                  className="input"
                  value={form.visionBaseUrl}
                  onChange={(e) => setForm({ ...form, visionBaseUrl: e.target.value })}
                  placeholder="https://api.openai.com/v1"
                  spellCheck={false}
                />
              </Field>
              <div className="field">
                <label>思考模式</label>
                <div className="settings-thinking">
                  <div className="settings-switch-row">
                    <Switch on={form.thinkingOrganize} onChange={(v) => setForm({ ...form, thinkingOrganize: v })} label="整理" />
                    <span>整理与判卷</span>
                  </div>
                  <div className="settings-switch-row">
                    <Switch on={form.thinkingVision} onChange={(v) => setForm({ ...form, thinkingVision: v })} label="视觉分图" />
                    <span>视觉分图</span>
                  </div>
                  <div className="settings-switch-row">
                    <Switch on={form.thinkingExplain} onChange={(v) => setForm({ ...form, thinkingExplain: v })} label="答案讲解" />
                    <span>答案讲解</span>
                  </div>
                </div>
              </div>
            </div>

            {form.hasKey || form.apiKey ? (
              <label className="check settings-check">
                <input
                  type="checkbox"
                  className="checkbox"
                  checked={form.clearKey}
                  onChange={(e) => setForm({ ...form, clearKey: e.target.checked })}
                />
                清除已保存的 Key
              </label>
            ) : null}

            <Field label="额外要求（可选）" hint="留空使用内置提示。">
              <textarea
                className="textarea settings-prompt"
                value={form.prompt}
                onChange={(e) => setForm({ ...form, prompt: e.target.value })}
                placeholder="例如：先点出错因，再给一句可复述的记忆点。"
              />
            </Field>
          </>
        ) : null}

        <div className="form-actions">
          <Button variant="primary" onClick={() => void saveAi()} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : <Save size={15} />} 保存 AI 设置
          </Button>
          {!aiOff ? (
            <>
              <Button onClick={() => void test("chat")} disabled={!canTest || testing !== null}>
                {testing === "chat" ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />} 测试连接
              </Button>
              {form.visionModel.trim() ? (
                <Button onClick={() => void test("vision")} disabled={!canTestVision || testing !== null}>
                  {testing === "vision" ? <Loader2 size={15} className="spin" /> : <Eye size={15} />} 测试视觉模型
                </Button>
              ) : null}
              {tested.vision ? (
                <span title={`视觉模型测试通过：${tested.vision}`}>
                  <Chip tone="ok"><Check size={12} /> 视觉可用</Chip>
                </span>
              ) : null}
            </>
          ) : null}
          {aiError && !leaveOpen ? (
            <div className="small" role="alert" style={{ color: "var(--bad)", fontWeight: 600, flexBasis: "100%" }}>
              {aiError}
            </div>
          ) : null}
        </div>
      </section>

      <section className="panel panel-pad">
        <div className="panel-head">
          <div className="panel-title settings-title"><Plug size={17} /> MCP 连接</div>
          {mcp?.running ? (
            <Chip tone="ok"><Check size={12} /> 运行中</Chip>
          ) : mcp?.enabled ? (
            <Chip tone="warn">未启动</Chip>
          ) : (
            <Chip>已关闭</Chip>
          )}
        </div>

        <div className="form-grid settings-grid">
          <Field label="启用本地服务" hint="只监听 127.0.0.1，不暴露到局域网。">
            <div className="settings-switch-row">
              <Switch on={mcpEnabled} onChange={setMcpEnabled} label="启用 MCP" />
            </div>
          </Field>
          <Field label="端口" hint="默认 17890；修改后需保存并应用。">
            <input
              className="input"
              inputMode="numeric"
              value={mcpPort}
              onChange={(e) => setMcpPort(e.target.value.replace(/[^0-9]/g, ""))}
              aria-label="MCP 端口"
            />
          </Field>
          <Field label="只读模式" hint="开启后拒绝导入、改题、改名等写操作。">
            <div className="settings-switch-row">
              <Switch on={mcpReadonly} onChange={setMcpReadonly} label="只读模式" />
            </div>
          </Field>
          <div className="field">
            <label>应用配置</label>
            <div className="form-actions">
              <Button size="sm" onClick={() => void applyMcp()} disabled={mcpBusy || !mcpDirty}>
                {mcpBusy ? <Loader2 size={14} className="spin" /> : <Save size={14} />} 保存并应用
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void regenerateMcp()} disabled={mcpBusy}>
                <RefreshCw size={14} /> 重置 Token
              </Button>
            </div>
            {mcpError && !leaveOpen ? (
              <div className="small" role="alert" style={{ color: "var(--bad)", fontWeight: 600, marginTop: 6 }}>
                {mcpError}
              </div>
            ) : null}
          </div>
        </div>

        {mcp ? (
          <div className="mcp-lines">
            <div className="mcp-line">
              <span className="mcp-label"><Globe size={13} /> 地址</span>
              <code>{mcp.url}</code>
              <Button size="sm" variant="ghost" onClick={() => void copyMcp(mcp.url, "url")} aria-label="复制 MCP 地址">
                <Copy size={13} /> {mcpCopied === "url" ? "已复制" : "复制"}
              </Button>
            </div>
            <div className="mcp-line">
              <span className="mcp-label"><KeyRound size={13} /> Token</span>
              <code className="mcp-token">{mcp.token}</code>
              <Button size="sm" variant="ghost" onClick={() => void copyMcp(mcp.token, "token")} aria-label="复制 MCP Token">
                <Copy size={13} /> {mcpCopied === "token" ? "已复制" : "复制"}
              </Button>
            </div>
            {mcp.lastError ? <div className="small mcp-error">{mcp.lastError}</div> : null}
            <div className="form-actions">
              <Button size="sm" variant="ghost" onClick={() => void copyMcp(mcpConfigText(), "config")}>
                <Copy size={13} /> {mcpCopied === "config" ? "已复制配置" : "复制配置"}
              </Button>
            </div>
            <details className="mcp-help">
              <summary>客户端配置示例</summary>
              <pre>{mcpConfigText()}</pre>
              <div className="small muted">不支持请求头的客户端可以用 <code>{mcp.url + "?token=" + mcp.token}</code>；这个链接含 Token，不要截图或转发。</div>
            </details>
          </div>
        ) : null}
      </section>

      <section className="panel panel-pad">
        <div className="panel-title settings-title"><Palette size={17} /> 外观 <Chip>自动保存</Chip></div>
        <div className="form-grid settings-grid">
          <Field label="主题色">
            <div className="seg settings-seg" role="group" aria-label="主题色">
              {ACCENTS.map((a) => (
                <button key={a.value} type="button" data-on={accent === a.value} onClick={() => setAccent(a.value)}>
                  {a.label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="明暗">
            <div className="seg settings-seg" role="group" aria-label="明暗">
              {THEMES.map((t) => (
                <button key={t.value} type="button" data-on={theme === t.value} onClick={() => setTheme(t.value)}>
                  {t.label}
                </button>
              ))}
            </div>
          </Field>
        </div>
      </section>

      <section className="panel panel-pad">
        <div className="panel-title settings-title"><Timer size={17} /> 默认计时 <Chip>自动保存</Chip></div>

        <div className="settings-presets">
          <div className="settings-chips">
            {form.presets.length ? (
              form.presets.map((m) => (
                <span className="settings-chip" key={m}>
                  {m} 分钟
                  <button type="button" onClick={() => removePreset(m)} aria-label={`删除 ${m} 分钟`}>
                    <X size={13} />
                  </button>
                </span>
              ))
            ) : (
              <span className="small muted">还没有预设。</span>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <div className="settings-preset-add">
              <input
                className="input"
                inputMode="numeric"
                value={presetInput}
                onChange={(e) => {
                  setPresetInput(e.target.value);
                  if (e.target.value === "") setPresetAttempted(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addPreset();
                  }
                }}
                placeholder="分钟数"
                aria-label="新增预设分钟数"
                aria-invalid={presetError ? true : undefined}
                aria-describedby={presetError ? presetErrorId : undefined}
              />
              <Button size="sm" onClick={addPreset} disabled={!parsedPreset.ok}>
                <Plus size={15} /> 添加
              </Button>
            </div>
            {presetError ? (
              <div id={presetErrorId} className="small" role="alert" style={{ color: "var(--bad)", fontWeight: 600, maxWidth: 220 }}>
                {presetError}
              </div>
            ) : null}
          </div>
        </div>

        <Field label="自定义计时默认值">
          <select
            className="select"
            value={form.defaultTimer}
            onChange={(e) => persistTimer(form.presets, Number(e.target.value))}
          >
            <option value={0}>不限时</option>
            {form.presets.map((m) => (
              <option key={m} value={m}>{m} 分钟</option>
            ))}
          </select>
        </Field>
      </section>

      <section className="panel panel-pad">
        <div className="panel-title settings-title"><Type size={17} /> 试卷排版 <Chip>自动保存</Chip></div>
        <PaperSettings
          style={paper}
          onChange={(next) => {
            setPaper(next);
            savePaperStyle(next);
          }}
        />
      </section>

      <section className="panel panel-pad">
        <div className="panel-title settings-title"><Database size={17} /> 数据与备份</div>
        <div className="panel-sub">
          备份包含题库数据库、听力音频与清单。换电脑时把整个备份文件夹复制到新电脑的备份目录，再点「恢复备份」。
        </div>
        {backupPath ? <div className="small muted" style={{ marginTop: 6, wordBreak: "break-all" }}>备份目录：<code>{backupPath}</code></div> : null}
        <div className="form-actions">
          <Button onClick={() => void backup()} disabled={backing}>
            {backing ? <Loader2 size={15} className="spin" /> : <Database size={15} />} 立即备份
          </Button>
          <Button variant="soft" onClick={() => void openRestore()} disabled={backing}>
            恢复备份
          </Button>
        </div>
      </section>

      <Modal open={restoreOpen} onClose={() => setRestoreOpen(false)} title="恢复备份" width={520}>
        <div className="panel-sub">
          恢复会覆盖当前题库、练习记录与错题；本机 AI Key 与 MCP 配置会保留。旧版 .db 备份不包含音频文件。
        </div>
        {backupsBusy ? (
          <div className="small muted backup-empty"><Loader2 size={15} className="spin" /> 正在读取备份…</div>
        ) : backups.length === 0 ? (
          <div className="small muted backup-empty">还没有备份。</div>
        ) : (
          <div className="backup-list">
            {backups.map((name) => (
              <div className="backup-row" key={name}>
                <span>{name}</span>
                <Button size="sm" variant="soft" onClick={() => void restore(name)} disabled={!!restoring}>
                  {restoring === name ? <Loader2 size={14} className="spin" /> : null} 恢复
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal open={leaveOpen} onClose={continueEditing} title="有未保存的更改" width={460}>
        <div className="panel-sub">{dirtySummary}</div>
        {leaveError ? (
          <div className="small" role="alert" style={{ color: "var(--bad)", fontWeight: 600, marginTop: 10 }}>
            {leaveError}
          </div>
        ) : null}
        <div className="form-actions" style={{ marginTop: 16, justifyContent: "flex-end" }}>
          <Button variant="ghost" onClick={continueEditing} disabled={leaving} data-autofocus>继续编辑</Button>
          <Button variant="danger" onClick={discardAndLeave} disabled={leaving}>放弃更改</Button>
          <Button variant="primary" onClick={() => void saveAndLeave()} disabled={leaving}>
            {leaving ? <Loader2 size={15} className="spin" /> : <Save size={15} />} 保存更改
          </Button>
        </div>
      </Modal>
    </main>
  );
}
