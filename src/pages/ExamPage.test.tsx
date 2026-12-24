// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import ExamPage from "./ExamPage";
import { api } from "../lib/api";
import { ThemeProvider } from "../lib/theme";
import type { AttemptDetail, AttemptQuestion } from "../lib/types";

vi.mock("../lib/api", () => ({
  isTauri: false,
  api: {
    getAttempt: vi.fn(),
    saveAnswer: vi.fn(),
    submitAttempt: vi.fn(),
    setAttemptTimer: vi.fn(),
    getSettings: vi.fn(),
    createAttempt: vi.fn(),
    resumeAttempt: vi.fn(),
    getSet: vi.fn(),
    assetUrl: vi.fn(),
    saveSettings: vi.fn(),
  },
}));

function q(id: number, number: number, answer_raw = ""): AttemptQuestion {
  return {
    id, set_id: 1, section_id: 1, material_id: null, number, label: String(number),
    qtype: "fill_blank", stem: "第 " + number + " 题题干", options: [],
    answer: { kind: "text", accept: ["答案"] }, explanation: "", points: 5, position: id,
    source: "", tags: [], archived: false, answer_raw, is_correct: null, score: null, graded_by: null,
  };
}

function attempt(patch: Partial<AttemptDetail> = {}): AttemptDetail {
  const questions = [q(101, 1), q(102, 2, "已保存的原文")];
  return {
    id: 77, set_id: 1, title: "长卷", mode: "exam", status: "in_progress",
    started_at: "2026-12-24 10:00:00", finished_at: null, total_score: 0, max_score: 10,
    question_count: 2, answered_count: 1, pending_count: 0, last_saved_at: null,
    time_limit: 0, timer_deadline_ms: null, zero_count: 0,
    question_ids: [101, 102], questions, sections: [{ id: 1, set_id: 1, key: "s1", title: "填空", kind: "fill", position: 1, material_id: null, question_count: 2 }],
    materials: [], registered_mistake_ids: [], set: null,
    ...patch,
  };
}

function renderExam(initialEntries = ["/exam/77"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: "/exam/:attemptId", element: <ExamPage /> },
      { path: "/", element: <div>首页目的地</div> },
    ],
    { initialEntries, initialIndex: initialEntries.length - 1 },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { ...view, client, router };
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })),
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  // Vitest 的 jsdom 与 Node 对 AbortSignal/Request 使用不同实现；数据路由器只读取 url 与 signal。
  class TestRequest {
    url: string;
    method: string;
    signal: AbortSignal;
    headers: unknown;
    constructor(input: string, init?: RequestInit) {
      this.url = String(input);
      this.method = init?.method ?? "GET";
      this.signal = init?.signal as AbortSignal;
      this.headers = init?.headers;
    }
  }
  vi.stubGlobal("Request", TestRequest);
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
  vi.mocked(api.getSettings).mockResolvedValue({ timer_presets: [30, 60] } as any);
  vi.mocked(api.saveAnswer).mockResolvedValue(undefined as any);
  vi.mocked(api.submitAttempt).mockResolvedValue(undefined as any);
  vi.mocked(api.setAttemptTimer).mockResolvedValue({ time_limit: 30, timer_deadline_ms: Date.now() + 60000 } as any);
  vi.mocked(api.getAttempt).mockResolvedValue(attempt());
});
afterEach(cleanup);

describe("练习页复查补修", () => {
  it("F02 保存退出等待期间锁定输入，退出前追加的文字也随保存写入", async () => {
    let resolveSave!: () => void;
    vi.mocked(api.saveAnswer).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveSave = resolve; }) as any,
    );
    renderExam();
    const input = await waitFor(() => {
      const el = document.querySelector("#sheet-row-102 input") as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    expect(input.value).toBe("已保存的原文");

    fireEvent.change(input, { target: { value: "已保存的原文，追加内容" } });
    expect(input.value).toBe("已保存的原文，追加内容");
    fireEvent.click(screen.getByRole("button", { name: /保存并退出/ }));

    await waitFor(() => expect(screen.getByRole("button", { name: /正在保存…/ })).toBeTruthy());
    expect(input.disabled).toBe(true);
    expect(api.saveAnswer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.saveAnswer).mock.calls[0].slice(0, 3)).toEqual([77, 102, "已保存的原文，追加内容"]);

    // 模拟保存等待期间仍有输入事件到达：控件已锁定，处理函数也同步拒绝，队列之外不能出现新文字。
    fireEvent.change(input, { target: { value: "已保存的原文，追加内容，不该出现" } });
    expect(input.value).toBe("已保存的原文，追加内容");
    expect(api.saveAnswer).toHaveBeenCalledTimes(1);

    await act(async () => { resolveSave(); });
    expect(await screen.findByText("首页目的地")).toBeTruthy();
    expect(api.saveAnswer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.saveAnswer).mock.calls[0].slice(0, 3)).toEqual([77, 102, "已保存的原文，追加内容"]);
  });

  it("F06 限时练习后退先提示，继续作答留页，确认后才返回", async () => {
    const deadline = Date.now() + 10 * 60_000;
    vi.mocked(api.getAttempt).mockResolvedValue(attempt({ time_limit: 30, timer_deadline_ms: deadline }));
    const { router } = renderExam(["/", "/exam/77"]);
    const input = await waitFor(() => {
      const el = document.querySelector("#sheet-row-101 input") as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    fireEvent.change(input, { target: { value: "后退前的新作答" } });

    await act(async () => { void router.navigate(-1); });
    expect(await screen.findByText("限时练习仍会计时")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/exam/77");
    expect(api.saveAnswer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "继续作答" }));
    await waitFor(() => expect(screen.queryByText("限时练习仍会计时")).toBeNull());
    expect(router.state.location.pathname).toBe("/exam/77");
    expect(input.disabled).toBe(false);

    await act(async () => { void router.navigate(-1); });
    await screen.findByText("限时练习仍会计时");
    const confirmLeave = document.querySelector(".modal .btn-primary") as HTMLButtonElement;
    fireEvent.click(confirmLeave);
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(api.saveAnswer).toHaveBeenCalledWith(77, 101, "后退前的新作答", expect.any(Number));
  });

  it("F08 答题卡收起时从交卷确认去补答，会先展开再等控件挂载并聚焦", async () => {
    renderExam();
    await waitFor(() => expect(document.querySelector("#sheet-row-101 input")).toBeTruthy());
    expect(document.querySelector(".col-sheet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起答题卡" }));
    await waitFor(() => expect(document.querySelector(".col-sheet")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    fireEvent.click(await screen.findByRole("button", { name: /去补答/ }));
    const target = await waitFor(() => {
      const el = document.querySelector("#sheet-row-101 input") as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(document.querySelector(".col-sheet")).toBeTruthy();
  });

  it("F08 窄窗抽屉把焦点留在内部，Esc 收起并归还焦点", async () => {
    renderExam();
    await waitFor(() => expect(document.querySelector("#sheet-row-101 input")).toBeTruthy());
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 900 });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(document.querySelector(".col-sheet")).toBeNull());
    const toggle = document.querySelector('button.exam-toggle[aria-label="答题卡"]') as HTMLButtonElement;
    toggle.focus();
    fireEvent.click(toggle);
    const drawer = await waitFor(() => {
      const el = document.querySelector(".exam-drawer") as HTMLElement;
      expect(el).toBeTruthy();
      return el;
    });
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".exam-drawer")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  it("F08 窄窗从交卷确认去补答，抽屉展开后聚焦目标控件而不是关闭按钮", async () => {
    renderExam();
    await waitFor(() => expect(document.querySelector("#sheet-row-101 input")).toBeTruthy());
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 900 });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(document.querySelector(".col-sheet")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    fireEvent.click(await screen.findByRole("button", { name: /去补答/ }));
    const target = await waitFor(() => {
      const drawer = document.querySelector(".exam-drawer");
      expect(drawer).toBeTruthy();
      const control = document.querySelector("#sheet-row-101 input") as HTMLInputElement;
      expect(control).toBeTruthy();
      return control;
    });
    await waitFor(() => expect(document.activeElement).toBe(target));
  });
});
