// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Modal } from "./ui";

function Harness() {
  const [first, setFirst] = useState(false);
  const [second, setSecond] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setFirst(true)}>打开第一层</button>
      <Modal open={first} onClose={() => setFirst(false)} title="第一层">
        <button type="button" data-autofocus onClick={() => setFirst(false)}>取消</button>
        <button type="button" onClick={() => setSecond(true)}>打开第二层</button>
      </Modal>
      <Modal open={second} onClose={() => setSecond(false)} title="第二层">
        <button type="button" data-autofocus onClick={() => setSecond(false)}>第二层取消</button>
      </Modal>
    </div>
  );
}

describe("Modal 焦点与层级", () => {
  afterEach(cleanup);

  it("打开时落在可逆动作，Tab 循环，Esc 只关最上层，关闭后焦点归位", async () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "打开第一层" });
    trigger.focus();
    fireEvent.click(trigger);
    const cancel = await screen.findByRole("button", { name: "取消" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));

    const firstDialog = screen.getByRole("dialog", { name: "第一层" });
    expect(firstDialog.getAttribute("aria-modal")).toBe("true");
    const close = screen.getByRole("button", { name: "关闭" });
    const secondTrigger = screen.getByRole("button", { name: "打开第二层" });

    // 在最后一个可聚焦元素按 Tab 会回到弹窗内第一个可聚焦元素。
    secondTrigger.focus();
    fireEvent.keyDown(secondTrigger, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    // 在第一个元素按 Shift+Tab 会循环到最后一个。
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(secondTrigger);

    fireEvent.click(secondTrigger);
    const secondCancel = await screen.findByRole("button", { name: "第二层取消" });
    await waitFor(() => expect(document.activeElement).toBe(secondCancel));
    expect(screen.getByRole("dialog", { name: "第二层" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "第二层" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "第一层" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "第一层" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("输入法组词期间不响应 Esc", async () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose} title="组词"><button data-autofocus>取消</button></Modal>);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "取消" })));
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });
});