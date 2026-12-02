"use client";
// 해석 결과의 대단원·중단원 이름 (#229): 더블클릭(또는 Enter·F2)으로 그 자리에서 고치고, ×로 지움
// 고칠 수 있다는 단서: 마우스를 올리면 점선 밑줄·연필 표시·"더블클릭해서 이름 바꾸기" 툴팁
import { type KeyboardEvent, useRef, useState } from "react";

export function ScopeName({ name, kind, busy, onRename, onDelete, strong }: {
  name: string;
  kind: "대단원" | "중단원";
  busy: boolean;
  onRename: (name: string) => Promise<boolean>;
  onDelete: () => void;
  strong?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  // Enter로 저장한 뒤 입력란이 사라지며 blur가 한 번 더 오는 경우 같은 요청을 두 번 보내지 않게
  const saving = useRef(false);
  // Esc로 닫을 때 사라지는 입력란의 blur가 고친 글자로 저장하지 않게 (#245 리뷰)
  const cancelled = useRef(false);
  const open = () => {
    if (busy) return;
    cancelled.current = false;
    setDraft(name);
  };
  const cancel = () => {
    cancelled.current = true;
    setDraft(null);
  };
  const save = async () => {
    if (draft === null || saving.current || cancelled.current) return;
    const next = draft.trim();
    if (!next || next === name) return setDraft(null);
    saving.current = true;
    try {
      if (await onRename(next)) setDraft(null);
    } finally {
      saving.current = false;
    }
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") void save();
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  };
  if (draft !== null) {
    return (
      <span className="scope-name editing">
        <input autoFocus aria-label={`${kind} 이름`} value={draft} disabled={busy} maxLength={200} onFocus={(e) => e.currentTarget.select()} onChange={(e) => setDraft(e.target.value)} onKeyDown={key} onBlur={() => void save()} />
      </span>
    );
  }
  const Tag = strong ? "strong" : "span";
  return (
    <span className="scope-name">
      <Tag
        className="scope-label"
        tabIndex={0}
        role="button"
        title="더블클릭해서 이름 바꾸기"
        aria-label={`${kind} ${name} — 더블클릭하거나 Enter로 이름 바꾸기`}
        onDoubleClick={open}
        onKeyDown={(e) => (e.key === "Enter" || e.key === "F2") && open()}
      >
        {name}
        <i className="scope-pencil" aria-hidden="true">✎</i>
      </Tag>
      <button type="button" className="scope-x" disabled={busy} title={`${kind} 지우기`} aria-label={`${kind} ${name} 지우기`} onClick={onDelete}>×</button>
    </span>
  );
}
