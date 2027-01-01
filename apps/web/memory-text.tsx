"use client";
import { useEffect, useRef, useState } from "react";

type TextRow = { title: string; content: string; version: number };
export function MemoryText<T extends TextRow>({
  row,
  heading,
  disabled,
  commit,
}: {
  row: T;
  heading: string;
  disabled: boolean;
  commit: (
    row: T,
    values?: Pick<TextRow, "title" | "content">,
  ) => Promise<void>;
}) {
  const title = useRef<HTMLElement>(null),
    body = useRef<HTMLSpanElement>(null);
  const [draft, start] = useState<T | null>(null);
  const [confirming, confirm] = useState(false);
  const [error, report] = useState("");
  const [pending, wait] = useState(false);
  const original = draft ?? row;
  const locked = disabled || pending || confirming;
  function reset() {
    if (body.current) body.current.textContent = row.content;
    if (title.current) title.current.textContent = row.title;
    report("");
    start(null);
  }
  async function submit(remove = false) {
    if (pending || disabled) return;
    const content = body.current?.innerText.trim() ?? "";
    const name = title.current?.innerText.trim() || heading;
    if (!remove) {
      if (!draft) return;
      if (content === original.content && name === original.title)
        return reset();
      if (!content || content.length > 12000 || name.length > 120) {
        report("未保存。正文需为 1–12000 字，标题最多 120 字。");
        return;
      }
    }
    wait(true);
    report("");
    try {
      await commit(original, remove ? undefined : { title: name, content });
      start(null);
    } catch {
      report(
        remove
          ? "删除失败，请核对最新版本。"
          : "未保存，修改仍在这里。请复制后刷新核对，或按 Esc 放弃修改。",
      );
    } finally {
      wait(false);
      confirm(false);
    }
  }
  const editable = {
    contentEditable: locked ? false : ("plaintext-only" as const),
    suppressContentEditableWarning: true,
    role: "textbox",
    onInput: () => {
      if (!draft) start(row);
      report("");
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        reset();
        return;
      }
      if (
        e.key === "Enter" &&
        (!e.shiftKey || e.currentTarget === title.current)
      ) {
        e.preventDefault();
        e.currentTarget.blur();
      }
    },
  };
  return (
    <div
      className="memory-fields"
      onBlur={(e) => {
        if (
          !e.currentTarget.contains(e.relatedTarget) &&
          !confirming &&
          !pending
        )
          void submit();
      }}
    >
      <div className="memory-text">
        {original.title !== heading && (
          <>
            <strong {...editable} ref={title} aria-label="记忆标题">
              {original.title}
            </strong>{" "}
            ·{" "}
          </>
        )}
        <span
          {...editable}
          ref={body}
          aria-label="记忆正文"
          aria-multiline="true"
        >
          {original.content}
        </span>
      </div>
      {confirming ? (
        <div className="remove-check">
          <small>确定删除这条记忆？</small>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              confirm(false);
              if (draft) body.current?.focus();
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => void submit(true)}
          >
            确认删除
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="remove-line"
          disabled={disabled || pending}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => confirm(true)}
        >
          删除
        </button>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function NewMemoryLine({
  heading,
  busy,
  error,
  cancel,
  submit,
}: {
  heading: string;
  busy: boolean;
  error: string;
  cancel: () => void;
  submit: (content: string) => void;
}) {
  const field = useRef<HTMLSpanElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    field.current?.focus();
  }, []);
  return (
    <div className="memory-text new-memory">
      <span
        ref={field}
        role="textbox"
        aria-label={"在" + heading + "添加记忆"}
        aria-multiline="true"
        contentEditable={busy ? false : "plaintext-only"}
        suppressContentEditableWarning
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || busy) return;
          if (e.key === "Escape") {
            e.preventDefault();
            cancelled.current = true;
            cancel();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        onBlur={(e) => {
          if (cancelled.current || busy) return;
          const text = e.currentTarget.innerText.trim();
          if (text) submit(text);
          else cancel();
        }}
      />
      {busy && <small role="status">保存中…</small>}
      {error && <small role="alert">{error} 点击文字可继续修改。</small>}
    </div>
  );
}
