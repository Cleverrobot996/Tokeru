import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { ArrowLeft, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export function Button({
  variant = "default",
  size,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "soft" | "ghost" | "danger";
  size?: "sm";
}) {
  return (
    <button
      className={clsx("btn", variant !== "default" && `btn-${variant}`, size === "sm" && "btn-sm", className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Chip({ tone = "default", children }: { tone?: "default" | "accent" | "ok" | "warn" | "bad"; children: ReactNode }) {
  return <span className={clsx("chip", tone !== "default" && `chip-${tone}`)}>{children}</span>;
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {hint ? <div className="small muted">{hint}</div> : null}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: number;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const token = Symbol("modal");
    modalStack.push(token);
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => {
      const root = dialogRef.current;
      if (!root) return;
      const preferred = root.querySelector<HTMLElement>("[data-autofocus]");
      const closeBtn = root.querySelector<HTMLElement>(".modal-close");
      const first = focusableInside(root)[0];
      (preferred ?? closeBtn ?? first ?? root).focus();
    }, 0);
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== token) return;
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const items = focusableInside(root);
      if (!items.length) {
        e.preventDefault();
        root.focus();
        return;
      }
      const active = document.activeElement;
      const idx = items.indexOf(active as HTMLElement);
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          items[items.length - 1].focus();
        }
      } else if (idx < 0 || idx === items.length - 1) {
        e.preventDefault();
        items[0].focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKey, true);
      const idx = modalStack.indexOf(token);
      if (idx >= 0) modalStack.splice(idx, 1);
      const previous = restoreRef.current;
      if (previous?.isConnected) window.requestAnimationFrame(() => previous.focus());
    };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <>
      <div className="modal-backdrop" onClick={onClose} />
      <div
        ref={dialogRef}
        className="modal"
        style={{ width: width ? `min(92vw, ${width}px)` : undefined }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
          <h3 id={titleId} style={{ margin: 0 }}>{title}</h3>
          <Button variant="ghost" className="icon-btn modal-close" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </Button>
        </div>
        {children}
      </div>
    </>,
    document.body,
  );
}

const modalStack: symbol[] = [];

function focusableInside(root: HTMLElement): HTMLElement[] {
  const selector =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.getAttribute("aria-hidden") !== "true" && !el.hasAttribute("hidden"),
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      type="button"
      className="switch"
      data-on={on ? "true" : "false"}
      aria-label={label}
      aria-pressed={on}
      onClick={() => onChange(!on)}
    />
  );
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="ai-output">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

export function Back({ to = "/" }: { to?: string }) {
  return (
    <a href={to} className="btn btn-ghost btn-sm" style={{ marginBottom: 10, paddingLeft: 0 }}>
      <ArrowLeft size={15} /> 返回
    </a>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
