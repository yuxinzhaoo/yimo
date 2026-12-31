"use client";
import { useEffect, useRef } from "react";

export function MemoryDrag({
  label,
  disabled,
  move,
}: {
  label: string;
  disabled: boolean;
  move: (category: string, before?: string) => void;
}) {
  const cancel = useRef<() => void>(() => {});
  useEffect(() => () => cancel.current(), []);
  return (
    <button
      type="button"
      className="memory-grip"
      disabled={disabled}
      title="拖动排序或移动分类，也可以用上下方向键排序"
      aria-label={"移动" + label}
      onKeyDown={(event) => {
        if (event.key === "Escape") cancel.current();
        if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const current =
          event.currentTarget.closest<HTMLElement>("[data-entry]")!;
        const group = current.closest<HTMLElement>("[data-section]")!;
        const entries = Array.from(
          group.querySelectorAll<HTMLElement>("[data-entry]"),
        );
        const index = entries.indexOf(current);
        if (event.key === "ArrowUp" && index > 0)
          move(group.dataset.section!, entries[index - 1].dataset.entry);
        if (event.key === "ArrowDown" && index < entries.length - 1)
          move(group.dataset.section!, entries[index + 2]?.dataset.entry);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        const handle = event.currentTarget,
          id = event.pointerId;
        const row = handle.closest<HTMLElement>("[data-entry]")!;
        const list = row.closest("dl")!;
        let line: HTMLElement | undefined,
          group: HTMLElement | null = null,
          frame = 0;
        let x = event.clientX,
          y = event.clientY;
        const clear = () => {
          line?.classList.remove("drop-here");
          group?.classList.remove("drop-group");
          line = undefined;
          group = null;
        };
        const locate = () => {
          clear();
          const hit = document
            .elementFromPoint(x, y)
            ?.closest<HTMLElement>("[data-section]");
          if (!hit || !list.contains(hit)) return;
          group = hit;
          group.classList.add("drop-group");
          line = Array.from(
            group.querySelectorAll<HTMLElement>("[data-entry],.add-memory"),
          ).find((el) => {
            const box = el.getBoundingClientRect();
            return (
              el !== row &&
              (el.matches(".add-memory") || y < box.top + box.height / 2)
            );
          });
          line?.classList.add("drop-here");
        };
        const scroll = () => {
          if (y < 64 || y > innerHeight - 64) {
            window.scrollBy(0, y < 64 ? -10 : 10);
            locate();
          }
          frame = requestAnimationFrame(scroll);
        };
        const update = (e: PointerEvent) => {
          x = e.clientX;
          y = e.clientY;
          if (!frame && Math.hypot(x - event.clientX, y - event.clientY) < 5)
            return;
          if (!frame) {
            row.classList.add("moving");
            frame = requestAnimationFrame(scroll);
          }
          locate();
        };
        const end = (e?: PointerEvent) => {
          const target = group?.dataset.section,
            before = line?.dataset.entry;
          cancelAnimationFrame(frame);
          clear();
          row.classList.remove("moving");
          handle.removeEventListener("pointermove", update);
          handle.removeEventListener("pointerup", end);
          handle.removeEventListener("lostpointercapture", end);
          if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
          cancel.current = () => {};
          if (e?.type === "pointerup" && target) move(target, before);
        };
        cancel.current = end;
        handle.setPointerCapture(id);
        handle.addEventListener("pointermove", update);
        handle.addEventListener("pointerup", end);
        handle.addEventListener("lostpointercapture", end);
      }}
    >
      ⠿
    </button>
  );
}
