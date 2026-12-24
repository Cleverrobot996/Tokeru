import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Clock3, Home, Library, NotebookPen, Settings2, Upload } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Toaster, toast } from "sonner";
import { TokeroMark } from "./Logo";
import { ThemeMenu } from "./ThemeMenu";
import { Button, Modal } from "./ui";
import { useSessionState } from "../lib/session";

/* 侧栏：默认 108px（图标在上、文字在下）；点开关完全收起（0px），内容铺满窗口。状态写进 localStorage。 */
const RAIL_KEY = "tokero:rail-collapsed";

/* 侧栏开关图标：面板轮廓 + 左侧分栏线。 */
function PanelGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={19}
      height={19}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.4" y="4.4" width="17.2" height="15.2" rx="3.2" />
      <path d="M9.2 4.7v14.6" />
    </svg>
  );
}

type NavItem = { to: string; label: string; icon: LucideIcon; end?: boolean };

const groups: { label: string; items: NavItem[] }[] = [
  {
    label: "学习",
    items: [
      { to: "/", label: "首页", icon: Home, end: true },
      { to: "/bank", label: "题库", icon: Library },
      { to: "/records", label: "练习记录", icon: Clock3 },
      { to: "/mistakes", label: "复练清单", icon: NotebookPen },
    ],
  },
  {
    label: "管理",
    items: [
      { to: "/import", label: "导入", icon: Upload },
      { to: "/settings", label: "设置", icon: Settings2 },
    ],
  },
];

function readRailOpen() {
  try {
    return localStorage.getItem(RAIL_KEY) !== "1";
  } catch {
    return true;
  }
}

/* 考试工作台是专注界面：整条顶栏都不渲染，答题区拿到完整高度。 */
function isExamRoute(pathname: string) {
  return pathname === "/exam" || pathname.startsWith("/exam/");
}

function inTauriRuntime() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

type CloseGuardDraft = { step: number; text: string; pasteBack: string };

/** 材料页还有原文或 AI 回贴稿，且尚未导入完成（step 2）。 */
function hasUnfinishedImport(draft: CloseGuardDraft) {
  return draft.step !== 2 && (draft.text.trim().length > 0 || draft.pasteBack.trim().length > 0);
}

export default function Shell() {
  const [railOpen, setRailOpen] = useState(readRailOpen);
  const railToggleRef = useRef<HTMLButtonElement | null>(null);
  const railOpenBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevRailOpen = useRef(railOpen);
  const location = useLocation();
  const [scrolled, setScrolled] = useState(false);
  const examMode = isExamRoute(location.pathname);
  const session = useSessionState();
  const importDraft = session.importDraft;
  const [closeAsk, setCloseAsk] = useState(false);
  const [closing, setClosing] = useState(false);
  /* 关闭监听只注册一次，用 ref 读取最新的路由模式与导入草稿。 */
  const closeGuardRef = useRef({ examMode, draft: importDraft });
  closeGuardRef.current = { examMode, draft: importDraft };

  useEffect(() => {
    try {
      localStorage.setItem(RAIL_KEY, railOpen ? "0" : "1");
    } catch {
      /* 隐私模式写不进去就只在本次会话生效 */
    }
  }, [railOpen]);

  /* 收起/展开后把焦点交给另一个开关，避免焦点停在已隐藏的按钮上。 */
  useEffect(() => {
    if (prevRailOpen.current === railOpen) return;
    prevRailOpen.current = railOpen;
    if (railOpen) railToggleRef.current?.focus();
    else railOpenBtnRef.current?.focus();
  }, [railOpen]);

  useEffect(() => {
    if (examMode) return;
    const onScroll = () => setScrolled(window.scrollY > 2);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [examMode]);

  useEffect(() => {
    if (examMode) setCloseAsk(false);
  }, [examMode]);

  // 桌面端：材料页有未完成导入时拦截关窗，先问「保留窗口继续编辑 / 放弃并关闭」，不自动保存草稿。
  useEffect(() => {
    if (!inTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        const off = await win.onCloseRequested((event) => {
          const latest = closeGuardRef.current;
          if (latest.examMode) {
            // 考试页自己监听关闭请求并负责保存；这里也必须阻止 Tauri 的默认销毁，避免抢在保存前关窗。
            event.preventDefault();
            return;
          }
          if (!hasUnfinishedImport(latest.draft)) return;
          event.preventDefault();
          setCloseAsk(true);
        });
        if (disposed) off();
        else unlisten = off;
      } catch {
        /* 浏览器预览或权限不可用时不拦截窗口。 */
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 浏览器模式无法拦截关窗，只能用原生离开确认保护未完成导入（桌面端由上面的关窗监听负责）。
  useEffect(() => {
    if (inTauriRuntime() || examMode || !hasUnfinishedImport(importDraft)) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [examMode, importDraft]);

  async function discardAndClose() {
    if (closing) return;
    setClosing(true);
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().destroy();
      setCloseAsk(false);
    } catch (e) {
      toast.error("关闭窗口失败：" + (e instanceof Error ? e.message : String(e)));
    } finally {
      setClosing(false);
    }
  }

  return (
    <div className={examMode ? "shell shell-exam" : "shell"} data-rail={railOpen ? "open" : "closed"}>
      {!examMode && <aside className="rail" id="rail" aria-label="主导航" aria-hidden={!railOpen}>
        <div className="rail-head">
          <button
            type="button"
            ref={railToggleRef}
            className="rail-toggle"
            onClick={() => setRailOpen(false)}
            aria-controls="rail"
            aria-expanded={railOpen}
            title="收起侧栏"
            aria-label="收起侧栏"
          >
            <PanelGlyph />
          </button>
          <NavLink to="/" className="rail-brand" title="Tokeru 首页" aria-label="Tokeru 首页">
            <span className="rail-mark" aria-hidden="true"><TokeroMark size={26} /></span>
            <span className="rail-brand-text">
              <span className="rail-name">Tokeru</span>
            </span>
          </NavLink>
        </div>

        <nav className="rail-nav">
          {groups.map((group) => (
            <div className="rail-group" key={group.label}>
              <div className="rail-group-label">{group.label}</div>
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    title={item.label}
                    aria-label={item.label}
                    className={({ isActive }) => "rail-link" + (isActive ? " active" : "")}
                  >
                    <Icon aria-hidden="true" />
                    <span className="rail-label">{item.label}</span>
                  </NavLink>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>}

      <div className="main">
        {!examMode && (
          <header className={["topbar", scrolled ? "scrolled" : ""].filter(Boolean).join(" ")}>
            <div className="crumbs">
              {!railOpen && (
                <button
                  type="button"
                  ref={railOpenBtnRef}
                  className="rail-open-btn"
                  onClick={() => setRailOpen(true)}
                  aria-controls="rail"
                  aria-expanded={railOpen}
                  title="展开侧栏"
                  aria-label="展开侧栏"
                >
                  <PanelGlyph />
                </button>
              )}
            </div>
            <div className="top-actions">
              <ThemeMenu />
            </div>
          </header>
        )}
        <Outlet />
      </div>
      {/* 通知整体抬高到底部操作栏之上，避免遮住题库、复练、结果与记录页的底栏按钮。 */}
      <Toaster
        position="bottom-right"
        richColors
        closeButton
        offset={{ bottom: 96, right: 20 }}
        mobileOffset={{ bottom: 136, right: 16 }}
      />
      <Modal
        open={closeAsk}
        onClose={() => {
          if (!closing) setCloseAsk(false);
        }}
        title="导入还没完成"
        width={460}
      >
        <p style={{ margin: "0 0 18px", color: "var(--text-2)", lineHeight: 1.75 }}>
          材料页还有未完成的导入草稿（原文或 AI 回贴稿）。现在关闭会丢失这些内容，且不会自动保存。
        </p>
        <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Button variant="ghost" disabled={closing} onClick={() => setCloseAsk(false)} data-autofocus>
            保留窗口继续编辑
          </Button>
          <Button variant="danger" disabled={closing} onClick={() => void discardAndClose()}>
            {closing ? "正在关闭…" : "放弃并关闭"}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
