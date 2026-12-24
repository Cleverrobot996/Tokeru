// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, RouterProvider, createMemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import SettingsPage from "./SettingsPage";
import { api } from "../lib/api";
import type { AppSettings, McpStatus } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
    aiModels: vi.fn(),
    aiTest: vi.fn(),
    mcpStatus: vi.fn(),
    mcpConfigure: vi.fn(),
    mcpRegenerateToken: vi.fn(),
    backupDir: vi.fn(),
    backupNow: vi.fn(),
    listBackups: vi.fn(),
    restoreBackup: vi.fn(),
    listSystemFonts: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn(), warning: vi.fn() },
}));

vi.mock("../lib/theme", () => ({
  useTheme: () => ({ theme: "light", accent: "violet", setTheme: vi.fn(), setAccent: vi.fn() }),
}));

const baseSettings: AppSettings = {
  model: "deepseek-chat",
  base_url: "https://api.deepseek.com",
  provider: "deepseek",
  vision_model: "",
  vision_base_url: "",
  thinking: false,
  thinking_organize: false,
  thinking_vision: false,
  thinking_explain: false,
  has_api_key: false,
  custom_prompt: "",
  timer_presets: [],
  default_timer: 0,
  accent: "violet",
  theme: "light",
};

const baseMcp: McpStatus = {
  enabled: false,
  port: 17890,
  readonly: true,
  running: false,
  url: "http://127.0.0.1:17890/mcp",
  token: "tk_test",
  lastError: null,
};

/*
 * jsdom 自带的 AbortSignal 与 Node 的 undici Request 不同源，数据路由创建导航请求时会报
 * "Expected signal to be an instance of AbortSignal"。测试里用只保存字段的 Request 替身绕开。
 */
class JsdomRequest {
  url: string;
  method: string;
  headers: Headers;
  signal: AbortSignal;
  body: BodyInit | null;
  constructor(input: RequestInfo | URL, init: RequestInit = {}) {
    this.url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    this.method = init.method ?? "GET";
    this.headers = new Headers(init.headers);
    this.signal = init.signal ?? new AbortController().signal;
    this.body = init.body ?? null;
  }
}

const nativeRequest = globalThis.Request;
beforeAll(() => {
  globalThis.Request = JsdomRequest as unknown as typeof Request;
});
afterAll(() => {
  globalThis.Request = nativeRequest;
});

function renderSettings() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function SettingsRoute() {
    return (
      <>
        <SettingsPage />
        <Link to="/other">离开设置</Link>
      </>
    );
  }
  const router = createMemoryRouter(
    [
      { path: "/settings", element: <SettingsRoute /> },
      { path: "/other", element: <div>其他页面</div> },
    ],
    { initialEntries: ["/settings"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}

async function waitForSettingsLoaded() {
  await screen.findByDisplayValue("deepseek-chat");
  await screen.findByText("http://127.0.0.1:17890/mcp");
}

describe("设置页：手动应用项的未保存保护", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.getSettings).mockResolvedValue({ ...baseSettings, timer_presets: [] });
    vi.mocked(api.saveSettings).mockResolvedValue({ ...baseSettings });
    vi.mocked(api.mcpStatus).mockResolvedValue({ ...baseMcp });
    vi.mocked(api.mcpConfigure).mockResolvedValue({ ...baseMcp });
    vi.mocked(api.mcpRegenerateToken).mockResolvedValue({ ...baseMcp });
    vi.mocked(api.backupDir).mockResolvedValue("C:\\backups");
    vi.mocked(api.listBackups).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it("预设输入保留 1.5、-3、1441 原样，原位报错并禁用添加，Enter 不保存", async () => {
    renderSettings();
    await waitForSettingsLoaded();
    const input = screen.getByLabelText("新增预设分钟数") as HTMLInputElement;
    const add = screen.getByRole("button", { name: /添加/ });
    const save = vi.mocked(api.saveSettings);

    fireEvent.change(input, { target: { value: "1.5" } });
    expect(input.value).toBe("1.5");
    expect(add.hasAttribute("disabled")).toBe(true);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("整数");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.change(input, { target: { value: "-3" } });
    expect(input.value).toBe("-3");
    expect(add.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("整数");
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.change(input, { target: { value: "1441" } });
    expect(input.value).toBe("1441");
    expect(add.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("1440");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(save).not.toHaveBeenCalled();
    expect(screen.getByText("还没有预设。")).toBeTruthy();
  });

  it("1 与 1440 可添加并按解析后的分钟数自动保存，自动保存项离开不拦截", async () => {
    const { router } = renderSettings();
    await waitForSettingsLoaded();
    const input = screen.getByLabelText("新增预设分钟数") as HTMLInputElement;
    const add = screen.getByRole("button", { name: /添加/ });

    fireEvent.change(input, { target: { value: "1" } });
    expect(add.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(add);
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ timer_presets: [1], default_timer: 0 }));
    expect(input.value).toBe("");
    expect(screen.getByRole("button", { name: "删除 1 分钟" })).toBeTruthy();

    fireEvent.change(input, { target: { value: "1440" } });
    expect(add.hasAttribute("disabled")).toBe(false);
    fireEvent.click(add);
    await waitFor(() => expect(api.saveSettings).toHaveBeenLastCalledWith({ timer_presets: [1, 1440], default_timer: 0 }));
    expect(screen.getByRole("button", { name: "删除 1440 分钟" })).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/other"));
    expect(screen.queryByRole("dialog", { name: "有未保存的更改" })).toBeNull();
  });

  it("改动 MCP 端口后导航被拦截；默认焦点在继续编辑，继续留页，放弃恢复后离开", async () => {
    const { router } = renderSettings();
    await waitForSettingsLoaded();
    const port = screen.getByLabelText("MCP 端口") as HTMLInputElement;
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);

    fireEvent.change(port, { target: { value: "12340" } });
    expect(port.value).toBe("12340");
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const dialog = await screen.findByRole("dialog", { name: "有未保存的更改" });
    expect(dialog.textContent).toContain("MCP 设置");
    expect(dialog.textContent).not.toContain("AI 设置");
    expect(router.state.location.pathname).toBe("/settings");
    const continueButton = within(dialog).getByRole("button", { name: "继续编辑" });
    await waitFor(() => expect(document.activeElement).toBe(continueButton));

    fireEvent.click(continueButton);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的更改" })).toBeNull());
    expect(router.state.location.pathname).toBe("/settings");
    expect(port.value).toBe("12340");

    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const again = await screen.findByRole("dialog", { name: "有未保存的更改" });
    fireEvent.click(within(again).getByRole("button", { name: "放弃更改" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/other"));
    expect(screen.getByText("其他页面")).toBeTruthy();
    expect(api.mcpConfigure).not.toHaveBeenCalled();
  });

  it("确认弹窗的保存更改会先应用 MCP，成功后才离开", async () => {
    vi.mocked(api.mcpConfigure).mockResolvedValue({
      ...baseMcp,
      port: 12340,
      url: "http://127.0.0.1:12340/mcp",
    });
    const { router } = renderSettings();
    await waitForSettingsLoaded();
    fireEvent.change(screen.getByLabelText("MCP 端口"), { target: { value: "12340" } });
    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const dialog = await screen.findByRole("dialog", { name: "有未保存的更改" });
    fireEvent.click(within(dialog).getByRole("button", { name: /保存更改/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/other"));
    expect(api.mcpConfigure).toHaveBeenCalledWith({ enabled: false, port: 12340, readonly: true });
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it("MCP 应用返回 lastError 时视为失败：留在设置页，保留输入与错误，之后可继续编辑", async () => {
    vi.mocked(api.mcpConfigure).mockResolvedValue({
      ...baseMcp,
      port: 12340,
      lastError: "无法监听 127.0.0.1:12340",
    });
    const { router } = renderSettings();
    await waitForSettingsLoaded();
    const port = screen.getByLabelText("MCP 端口") as HTMLInputElement;
    fireEvent.change(port, { target: { value: "12340" } });
    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const dialog = await screen.findByRole("dialog", { name: "有未保存的更改" });
    fireEvent.click(within(dialog).getByRole("button", { name: /保存更改/ }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain("无法监听 127.0.0.1:12340"),
    );
    expect(router.state.location.pathname).toBe("/settings");
    expect(port.value).toBe("12340");
    expect(dialog.textContent).toContain("MCP 设置");
    expect(api.mcpConfigure).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("MCP 操作失败：无法监听 127.0.0.1:12340");

    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的更改" })).toBeNull());
    expect(port.value).toBe("12340");
    expect(screen.getByRole("alert").textContent).toContain("无法监听 127.0.0.1:12340");
    expect(screen.getByRole("button", { name: /保存并应用/ }).hasAttribute("disabled")).toBe(false);
  });

  it("AI 表单同样受保护：保存失败留在当前页并保留输入，重试成功后离开", async () => {
    vi.mocked(api.saveSettings).mockRejectedValueOnce(new Error("磁盘已满"));
    const { router } = renderSettings();
    await waitForSettingsLoaded();
    const model = screen.getByDisplayValue("deepseek-chat") as HTMLInputElement;
    fireEvent.change(model, { target: { value: "deepseek-reasoner" } });

    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const dialog = await screen.findByRole("dialog", { name: "有未保存的更改" });
    expect(dialog.textContent).toContain("AI 设置");
    expect(dialog.textContent).not.toContain("MCP 设置");
    fireEvent.click(within(dialog).getByRole("button", { name: /保存更改/ }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("保存失败：磁盘已满"));
    expect(router.state.location.pathname).toBe("/settings");
    expect(model.value).toBe("deepseek-reasoner");
    expect(toast.error).toHaveBeenCalledWith("保存失败：磁盘已满");

    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的更改" })).toBeNull());
    expect(model.value).toBe("deepseek-reasoner");
    expect(screen.getByRole("alert").textContent).toContain("保存失败：磁盘已满");

    vi.mocked(api.saveSettings).mockResolvedValueOnce({ ...baseSettings, model: "deepseek-reasoner" });
    fireEvent.click(screen.getByRole("link", { name: "离开设置" }));
    const retry = await screen.findByRole("dialog", { name: "有未保存的更改" });
    fireEvent.click(within(retry).getByRole("button", { name: /保存更改/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/other"));
    expect(api.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ model: "deepseek-reasoner" }));
  });
});
