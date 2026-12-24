// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import RecordsPage from "./RecordsPage";
import { api } from "../lib/api";
import { recentLocalRange } from "../lib/labels";
import type { AttemptDetail, AttemptSummary, RecordPage } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    listRecords: vi.fn(),
    listRecordIds: vi.fn(),
    getAttempt: vi.fn(),
    deleteAttempt: vi.fn(),
    collectMistakes: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

type ListRecordsParams = NonNullable<Parameters<typeof api.listRecords>[0]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function summary(over: Partial<AttemptSummary> & Pick<AttemptSummary, "id" | "title" | "status">): AttemptSummary {
  return {
    set_id: 1,
    mode: "exam",
    started_at: "2026-12-20 09:00:00",
    finished_at: null,
    total_score: 0,
    max_score: 5,
    question_count: 2,
    answered_count: 1,
    pending_count: 0,
    last_saved_at: "2026-12-20 09:05:00",
    time_limit: 0,
    timer_deadline_ms: null,
    zero_count: 0,
    ...over,
  };
}

function pendingRow(id: number, title: string): AttemptSummary {
  return summary({
    id,
    title,
    status: "submitted",
    finished_at: "2026-12-20 09:40:00",
    total_score: 2,
    pending_count: 1,
  });
}

function doneRow(id: number, title: string): AttemptSummary {
  return summary({
    id,
    title,
    status: "submitted",
    finished_at: "2026-12-20 09:40:00",
    total_score: 5,
    pending_count: 0,
  });
}

function attemptDetail(id: number, status: AttemptSummary["status"]): AttemptDetail {
  return { id, status } as unknown as AttemptDetail;
}

function renderRecords(initialEntry = "/records") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const locRef: { current: ReturnType<typeof useLocation> | null } = { current: null };
  function Probe() {
    const loc = useLocation();
    locRef.current = loc;
    return <span data-testid="location">{loc.pathname + loc.search}</span>;
  }
  function ResultProbe() {
    const loc = useLocation();
    const nav = useNavigate();
    const from = (loc.state as { from?: string } | null)?.from ?? "";
    return (
      <div>
        <span data-testid="result-location">{loc.pathname + loc.search}</span>
        <span data-testid="result-from">{from}</span>
        <button type="button" onClick={() => nav(from || "/records", { replace: true })}>返回记录</button>
      </div>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/records" element={<><RecordsPage /><Probe /></>} />
          <Route path="/attempts/:attemptId" element={<ResultProbe />} />
          <Route path="/exam/:attemptId" element={<ResultProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, locRef };
}

function statusButton(name: string): HTMLButtonElement {
  return within(screen.getByRole("group", { name: "练习状态" })).getByRole("button", { name }) as HTMLButtonElement;
}

function dateButton(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

function rowOf(title: string): HTMLElement {
  return screen.getByText(title).closest(".list-row") as HTMLElement;
}

function rowButton(title: string): HTMLButtonElement {
  const button = rowOf(title).querySelector("button.records-pick");
  if (!button) throw new Error("missing pick button");
  return button as HTMLButtonElement;
}

function pickedCount(): string | null | undefined {
  return document.querySelector(".sticky-actions b")?.textContent;
}

describe("记录页筛选、全选与删除", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    vi.mocked(api.deleteAttempt).mockResolvedValue(null);
    vi.mocked(api.collectMistakes).mockResolvedValue(null);
    vi.mocked(api.getAttempt).mockRejectedValue(new Error("unexpected getAttempt"));
  });

  afterEach(cleanup);

  it("切换筛选后旧的全选响应被丢弃，不选择任何记录且列表与底栏一致", async () => {
    const pending = pendingRow(1, "甲待评卷");
    const done = doneRow(2, "乙完成卷");
    vi.mocked(api.listRecords).mockImplementation(async (p: ListRecordsParams = {}) => {
      if (p.status === "pending") return { total: 1, records: [pending] };
      return { total: 2, records: [pending, done] };
    });
    const oldRequest = deferred<number[]>();
    vi.mocked(api.listRecordIds).mockReturnValueOnce(oldRequest.promise);
    const { locRef } = renderRecords();

    await screen.findByText("乙完成卷");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    expect(await screen.findByRole("button", { name: /读取中…/ })).toBeTruthy();

    fireEvent.click(statusButton("待评"));
    await waitFor(() => expect(screen.queryByText("乙完成卷")).toBeNull());
    expect(await screen.findByText("甲待评卷")).toBeTruthy();
    await waitFor(() => expect(locRef.current?.search).toBe("?status=pending&range=all"));

    await act(async () => {
      oldRequest.resolve([1, 2]);
      await oldRequest.promise;
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /全选筛选结果 1/ })).toBeTruthy());
    expect(document.querySelector(".sticky-actions")).toBeNull();
    expect(rowButton("甲待评卷").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("1 次练习")).toBeTruthy();
  });

  it("当前筛选下新全选得到该筛选跨页的全部 ID", async () => {
    const range = recentLocalRange(7);
    const ids = Array.from({ length: 60 }, (_, i) => 1001 + i);
    vi.mocked(api.listRecords).mockResolvedValue({ total: 60, records: [pendingRow(1001, "第一页甲"), pendingRow(1002, "第一页乙")] });
    vi.mocked(api.listRecordIds).mockResolvedValue(ids);
    renderRecords("/records?status=pending&range=7");

    await screen.findByText("第一页甲");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 60/ }));
    await waitFor(() => expect(pickedCount()).toBe("60"));
    expect(api.listRecordIds).toHaveBeenCalledWith(range.from, range.to, "pending");
    expect(screen.getByText("60 次练习 · 已加载 2 条")).toBeTruthy();
    expect(rowButton("第一页甲").getAttribute("aria-pressed")).toBe("true");
    expect(rowButton("第一页乙").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /取消全选/ })).toBeTruthy();
  });

  it("批量删除部分失败时只提示成功数，失败项保留并持续显示错误", async () => {
    const rows = [pendingRow(1, "记录一"), pendingRow(2, "记录二"), pendingRow(3, "记录三")];
    let alive = [...rows];
    vi.mocked(api.listRecords).mockImplementation(async () => ({ total: alive.length, records: [...alive] }));
    vi.mocked(api.listRecordIds).mockResolvedValue([1, 2, 3]);
    vi.mocked(api.deleteAttempt).mockImplementation(async (id: number) => {
      if (id === 2) throw new Error("磁盘只读");
      alive = alive.filter((r) => r.id !== id);
      return null;
    });
    renderRecords("/records?status=pending");

    await screen.findByText("记录一");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 3/ }));
    await waitFor(() => expect(pickedCount()).toBe("3"));
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /删除 3 条/ }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("已删除 2 条记录"));
    expect(toast.success).not.toHaveBeenCalledWith("已删除 3 条记录");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("有 1 条未删除");
    expect(alert.textContent).toContain("记录 2");
    expect(alert.textContent).toContain("磁盘只读");
    await waitFor(() => expect(screen.queryByText("记录一")).toBeNull());
    expect(screen.getByText("记录二")).toBeTruthy();
    await waitFor(() => expect(pickedCount()).toBe("1"));
    expect(rowButton("记录二").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("有 1 条未删除");
    expect(toast.error).toHaveBeenCalledWith("有 1 条记录未删除");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("批量删除全部失败时不显示成功提示，并保留全部失败项", async () => {
    const rows = [pendingRow(11, "失败一"), pendingRow(12, "失败二")];
    vi.mocked(api.listRecords).mockResolvedValue({ total: 2, records: rows });
    vi.mocked(api.listRecordIds).mockResolvedValue([11, 12]);
    vi.mocked(api.deleteAttempt).mockRejectedValue(new Error("离线"));
    renderRecords("/records?status=pending");

    await screen.findByText("失败一");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    await waitFor(() => expect(pickedCount()).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /删除 2 条/ }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("有 2 条未删除");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("有 2 条记录未删除");
    expect(pickedCount()).toBe("2");
    expect(rowButton("失败一").getAttribute("aria-pressed")).toBe("true");
    expect(rowButton("失败二").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("单条删除失败保留选择并可重试，重试成功后清除错误", async () => {
    const row = pendingRow(21, "单条失败卷");
    let alive = [row];
    vi.mocked(api.listRecords).mockImplementation(async () => ({ total: alive.length, records: [...alive] }));
    vi.mocked(api.listRecordIds).mockResolvedValue([21]);
    vi.mocked(api.deleteAttempt)
      .mockRejectedValueOnce(new Error("locked"))
      .mockImplementationOnce(async () => {
        alive = [];
        return null;
      });
    renderRecords("/records?status=pending");

    await screen.findByText("单条失败卷");
    fireEvent.click(screen.getByRole("button", { name: "删除记录" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /删除 1 条/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("有 1 条未删除");
    expect(toast.success).not.toHaveBeenCalled();
    expect(pickedCount()).toBe("1");
    expect(rowButton("单条失败卷").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    const retryDialog = await screen.findByRole("dialog");
    fireEvent.click(within(retryDialog).getByRole("button", { name: /删除 1 条/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("记录已删除"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(screen.queryByText("单条失败卷")).toBeNull());
    expect(document.querySelector(".sticky-actions")).toBeNull();
  });

  it("从 URL 初始化待评与近 7 天筛选", async () => {
    const range = recentLocalRange(7);
    vi.mocked(api.listRecords).mockResolvedValue({ total: 1, records: [pendingRow(31, "待评记录")] });
    renderRecords("/records?status=pending&range=7");

    await screen.findByText("待评记录");
    expect(statusButton("待评").getAttribute("aria-pressed")).toBe("true");
    expect(statusButton("全部").getAttribute("aria-pressed")).toBe("false");
    expect(dateButton("近 7 天").className).toContain("btn-soft");
    expect(api.listRecords).toHaveBeenCalledWith({ from: range.from, to: range.to, status: "pending", limit: 50, offset: 0 });
  });

  it("仅带 status 的地址默认全部日期", async () => {
    vi.mocked(api.listRecords).mockResolvedValue({ total: 1, records: [pendingRow(32, "待评记录二")] });
    renderRecords("/records?status=pending");

    await screen.findByText("待评记录二");
    expect(statusButton("待评").getAttribute("aria-pressed")).toBe("true");
    expect(dateButton("全部日期").className).toContain("btn-soft");
    expect(api.listRecords).toHaveBeenCalledWith({ from: undefined, to: undefined, status: "pending", limit: 50, offset: 0 });
  });

  it("切换日期同步 URL，去评分带完整过滤条件且返回后恢复筛选", async () => {
    const range = recentLocalRange(7);
    vi.mocked(api.listRecords).mockResolvedValue({ total: 1, records: [pendingRow(41, "待评回跳卷")] });
    const { locRef } = renderRecords("/records?status=pending");

    await screen.findByText("待评回跳卷");
    fireEvent.click(dateButton("近 7 天"));
    await waitFor(() => expect(locRef.current?.search).toBe("?status=pending&range=7"));
    await waitFor(() =>
      expect(api.listRecords).toHaveBeenLastCalledWith({ from: range.from, to: range.to, status: "pending", limit: 50, offset: 0 }),
    );

    fireEvent.click(screen.getByRole("button", { name: /去评分/ }));
    expect((await screen.findByTestId("result-from")).textContent).toBe("/records?status=pending&range=7");
    fireEvent.click(screen.getByRole("button", { name: "返回记录" }));
    await screen.findByText("待评回跳卷");
    expect(statusButton("待评").getAttribute("aria-pressed")).toBe("true");
    expect(dateButton("近 7 天").className).toContain("btn-soft");
    await waitFor(() =>
      expect(api.listRecords).toHaveBeenLastCalledWith({ from: range.from, to: range.to, status: "pending", limit: 50, offset: 0 }),
    );
  });

  it("自定义起止日期从 URL 恢复、变更时同步 URL，看结果带完整条件", async () => {
    vi.mocked(api.listRecords).mockResolvedValue({ total: 1, records: [doneRow(51, "已完成卷")] });
    const { locRef } = renderRecords("/records?status=done&range=custom&from=2026-12-01&to=2026-12-20");

    await screen.findByText("已完成卷");
    expect(statusButton("已完成").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("起始日期") as HTMLInputElement).value).toBe("2026-12-01");
    expect((screen.getByLabelText("结束日期") as HTMLInputElement).value).toBe("2026-12-20");
    expect(api.listRecords).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-20", status: "done", limit: 50, offset: 0 });

    fireEvent.change(screen.getByLabelText("起始日期"), { target: { value: "2026-12-02" } });
    await waitFor(() => expect(locRef.current?.search).toBe("?status=done&range=custom&from=2026-12-02&to=2026-12-20"));
    await waitFor(() =>
      expect(api.listRecords).toHaveBeenLastCalledWith({ from: "2026-12-02", to: "2026-12-20", status: "done", limit: 50, offset: 0 }),
    );

    fireEvent.click(screen.getByRole("button", { name: /看结果/ }));
    expect((await screen.findByTestId("result-from")).textContent).toBe("/records?status=done&range=custom&from=2026-12-02&to=2026-12-20");
  });

  it("手动勾选或取消会使在途全选请求失效", async () => {
    const rows = [pendingRow(61, "手动甲"), pendingRow(62, "手动乙")];
    vi.mocked(api.listRecords).mockResolvedValue({ total: 2, records: rows });
    const first = deferred<number[]>();
    const second = deferred<number[]>();
    vi.mocked(api.listRecordIds).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderRecords("/records?status=pending");

    await screen.findByText("手动甲");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    expect(await screen.findByRole("button", { name: /读取中…/ })).toBeTruthy();
    fireEvent.click(rowButton("手动甲"));
    await waitFor(() => expect((screen.getByRole("button", { name: /全选筛选结果 2/ }) as HTMLButtonElement).disabled).toBe(false));
    expect(pickedCount()).toBe("1");
    await act(async () => {
      first.resolve([61, 62]);
      await first.promise;
    });
    await waitFor(() => expect(pickedCount()).toBe("1"));
    expect(rowButton("手动甲").getAttribute("aria-pressed")).toBe("true");
    expect(rowButton("手动乙").getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    expect(await screen.findByRole("button", { name: /读取中…/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(document.querySelector(".sticky-actions")).toBeNull();
    await act(async () => {
      second.resolve([61, 62]);
      await second.promise;
    });
    await waitFor(() => expect((screen.getByRole("button", { name: /全选筛选结果 2/ }) as HTMLButtonElement).disabled).toBe(false));
    expect(document.querySelector(".sticky-actions")).toBeNull();
    expect(rowButton("手动甲").getAttribute("aria-pressed")).toBe("false");
  });

  it("确认删除前筛选范围变化则取消且不删除任何记录", async () => {
    const pending = pendingRow(71, "范围甲");
    const done = doneRow(72, "范围乙");
    vi.mocked(api.listRecords).mockImplementation(async (p: ListRecordsParams = {}) => {
      if (p.status === "pending") return { total: 1, records: [pending] };
      return { total: 2, records: [pending, done] };
    });
    vi.mocked(api.listRecordIds).mockResolvedValue([71]);
    renderRecords("/records");

    await screen.findByText("范围乙");
    fireEvent.click(rowButton("范围甲"));
    expect(pickedCount()).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();

    fireEvent.click(statusButton("待评"));
    await waitFor(() => expect(screen.queryByText("范围乙")).toBeNull());
    expect(toast.message).toHaveBeenCalledWith("筛选已变化，已清空所选记录");
    const dialogNow = screen.getByRole("dialog");
    fireEvent.click(within(dialogNow).getByRole("button", { name: /删除 1 条/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.deleteAttempt).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.message).toHaveBeenCalledWith("筛选范围已变化，已取消本次删除");
  });

  it("确认删除前用当前筛选结果核对 ID，范围缩减则取消并只保留范围内选择", async () => {
    const rows = [pendingRow(81, "核对甲"), pendingRow(82, "核对乙")];
    vi.mocked(api.listRecords).mockResolvedValue({ total: 2, records: rows });
    vi.mocked(api.listRecordIds).mockResolvedValueOnce([81, 82]).mockResolvedValueOnce([81]);
    renderRecords("/records?status=pending");

    await screen.findByText("核对甲");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    await waitFor(() => expect(pickedCount()).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /删除 2 条/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.deleteAttempt).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.message).toHaveBeenCalledWith("当前筛选范围已变化，已取消本次删除");
    await waitFor(() => expect(pickedCount()).toBe("1"));
    expect(rowButton("核对甲").getAttribute("aria-pressed")).toBe("true");
    expect(rowButton("核对乙").getAttribute("aria-pressed")).toBe("false");
  });

  it("准备删除期间筛选变化则取消，不进入确认也不删除", async () => {
    const loaded = pendingRow(91, "已加载甲");
    vi.mocked(api.listRecords).mockImplementation(async (p: ListRecordsParams = {}) => {
      if (p.status === "done") return { total: 0, records: [] };
      return { total: 2, records: [loaded] };
    });
    vi.mocked(api.listRecordIds).mockResolvedValue([91, 92]);
    const detail = deferred<AttemptDetail>();
    vi.mocked(api.getAttempt).mockReturnValueOnce(detail.promise);
    renderRecords("/records?status=pending");

    await screen.findByText("已加载甲");
    fireEvent.click(screen.getByRole("button", { name: /全选筛选结果 2/ }));
    await waitFor(() => expect(pickedCount()).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /删除所选/ }));
    await waitFor(() => expect(api.getAttempt).toHaveBeenCalledWith(92));

    fireEvent.click(statusButton("已完成"));
    await waitFor(() => expect(screen.queryByText("已加载甲")).toBeNull());
    await act(async () => {
      detail.resolve(attemptDetail(92, "submitted"));
      await detail.promise;
    });
    await waitFor(() => expect(toast.message).toHaveBeenCalledWith("筛选已变化，已取消本次删除"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.deleteAttempt).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
