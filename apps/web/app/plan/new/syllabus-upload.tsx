"use client";
// F02 실라버스 탭 (#169): 강의계획서 파일 올리기 + (선택) 계획서 텍스트 + 시험범위 한 줄 → 서비스 LLM이 직접 읽음 (#166·#168)
// 짭라버스·문제 리스트는 지금처럼 외부 AI 프롬프트 + 붙여넣기 (plan-builder)
// TXT 파일은 브라우저에서 글자로 읽어 계획서 텍스트(text)에 붙여 보냄 — 업로드 API의 파일 형식(PDF·이미지)은 그대로
import { type ChangeEvent, type DragEvent, useRef, useState } from "react";
import { api, errorText } from "@/lib/client/api";

export interface SyllabusLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxTextChars: number;
  maxScopeChars: number;
  /** 받는 파일 형식 (MIME) */
  mimes: readonly string[];
}

const MIME_LABEL: Record<string, string> = { "application/pdf": "PDF", "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP" };
const MB = 1024 * 1024;
const formatSize = (b: number) => (b >= MB ? `${(b / MB).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
/** 시험범위를 못 정했다는 안내인지 (에이전트 warnings 문구 기준) */
export const isScopeWarning = (w: string) => /시험\s*범위/.test(w);
const isTxt = (f: File) => f.type === "text/plain" || /\.txt$/i.test(f.name);

/** TXT를 글자로 읽음. UTF-8이 아니면 한국어 윈도우 기본(EUC-KR·CP949)으로 다시 읽음 */
async function readTxt(f: File): Promise<string> {
  const buf = await f.arrayBuffer();
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    s = new TextDecoder("euc-kr").decode(buf);
  }
  return s.replace(/^\uFEFF/, "");
}

export default function SyllabusUpload<R extends { warnings: string[] }>({
  courseId,
  limits,
  ai,
  scopeHint,
  onResult,
  onError,
}: {
  courseId: string;
  limits: SyllabusLimits;
  ai: "gemini" | "mock";
  /** 직전 해석 결과에 시험범위 안내가 있었는지 → 시험범위 칸을 가리킴 */
  scopeHint: boolean;
  onResult: (r: R) => void;
  onError: (text: string) => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [txts, setTxts] = useState<{ name: string; text: string }[]>([]);
  const [text, setText] = useState("");
  const [scope, setScope] = useState("");
  const [rejects, setRejects] = useState<string[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scopeRef = useRef<HTMLInputElement>(null);
  const total = files.reduce((s, f) => s + f.size, 0);
  const typesText = [...limits.mimes.map((m) => MIME_LABEL[m] ?? m), "TXT"].join(" · ");
  /** 보낼 계획서 텍스트 = 붙여 넣은 글 + TXT 파일 내용 */
  const combinedText = [text.trim(), ...txts.map((t) => `[${t.name}]\n${t.text.trim()}`)].filter(Boolean).join("\n\n");
  const textOver = combinedText.length > limits.maxTextChars;

  /** 올리기 전에 형식·개수·합계 크기를 확인해 받을 수 있는 파일만 담음. TXT는 글자로 읽어 따로 담음 */
  async function add(list: FileList | File[]) {
    const next = [...files];
    const nextTxt = [...txts];
    const out: string[] = [];
    let sum = total;
    for (const f of Array.from(list)) {
      if (isTxt(f)) {
        if (f.size === 0) out.push(`${f.name}: 빈 파일이에요`);
        else if (nextTxt.some((x) => x.name === f.name)) continue;
        else {
          const t = (await readTxt(f)).trim();
          if (!t) out.push(`${f.name}: 읽을 글자가 없어요`);
          else nextTxt.push({ name: f.name, text: t });
        }
      } else if (!limits.mimes.includes(f.type)) out.push(`${f.name}: ${typesText} 파일만 올릴 수 있어요`);
      else if (f.size === 0) out.push(`${f.name}: 빈 파일이에요`);
      else if (next.length >= limits.maxFiles) out.push(`${f.name}: 파일은 최대 ${limits.maxFiles}개까지예요`);
      else if (sum + f.size > limits.maxTotalBytes) out.push(`${f.name}: 합계가 ${limits.maxTotalBytes / MB}MB를 넘어요. 파일 용량을 줄이거나, 계획서 글을 복사해 아래에 붙여 넣어 주세요`);
      else if (next.some((x) => x.name === f.name && x.size === f.size)) continue;
      else {
        next.push(f);
        sum += f.size;
      }
    }
    setFiles(next);
    setTxts(nextTxt);
    setRejects(out);
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void add(e.dataTransfer.files);
  };
  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) void add(Array.from(e.target.files));
    e.target.value = "";
  };

  const submit = async () => {
    setBusy(true);
    try {
      const form = new FormData();
      form.set("kind", "SYLLABUS");
      for (const f of files) form.append("files", f);
      if (combinedText) form.set("text", combinedText);
      if (scope.trim()) form.set("exam_scope", scope);
      const r = await api<R>(`/api/courses/${courseId}/sources`, { method: "POST", form });
      onResult(r);
      setFiles([]);
      setTxts([]);
      setText("");
      setRejects([]);
      if (r.warnings.some(isScopeWarning)) scopeRef.current?.focus();
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = !busy && !!courseId && !textOver && (files.length > 0 || combinedText.length > 0);

  return (
    <div className="syllabus">
      <p className="step-line">① 강의계획서 파일을 올려 주세요</p>
      <div
        className={`dropzone${over ? " over" : ""}`}
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <strong>파일을 끌어다 놓거나 눌러서 고르세요</strong>
        <span className="label">{typesText} · 최대 {limits.maxFiles}개 · 합계 {limits.maxTotalBytes / MB}MB (TXT는 글자로 읽어서 보내요)</span>
        <input ref={inputRef} type="file" multiple accept={[...limits.mimes, ".txt", "text/plain"].join(",")} onChange={onPick} hidden />
      </div>
      {(files.length > 0 || txts.length > 0) && (
        <ul className="file-list">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`}>
              <span className="file-kind">{MIME_LABEL[f.type] ?? "파일"}</span>
              <span className="file-name">{f.name}</span>
              <span className="label num">{formatSize(f.size)}</span>
              <button className="ghost sm" aria-label={`${f.name} 빼기`} onClick={() => setFiles(files.filter((_, j) => j !== i))} disabled={busy}>빼기</button>
            </li>
          ))}
          {txts.map((t, i) => (
            <li key={`txt-${t.name}`}>
              <span className="file-kind">TXT</span>
              <span className="file-name">{t.name}</span>
              <span className="label num">{t.text.length.toLocaleString()}자</span>
              <button className="ghost sm" aria-label={`${t.name} 빼기`} onClick={() => setTxts(txts.filter((_, j) => j !== i))} disabled={busy}>빼기</button>
            </li>
          ))}
          <li className="file-total label num">
            {files.length}/{limits.maxFiles}개 · {formatSize(total)} / {limits.maxTotalBytes / MB}MB
            {txts.length > 0 && ` · 텍스트 ${combinedText.length.toLocaleString()} / ${limits.maxTextChars.toLocaleString()}자`}
          </li>
        </ul>
      )}
      {textOver && <p className="warn-text small"><i className="storm-dot" />계획서 텍스트(붙여 넣은 글 + TXT)가 {limits.maxTextChars.toLocaleString()}자를 넘어요. 일부를 빼 주세요.</p>}
      {rejects.map((r) => (
        <p key={r} className="warn-text small"><i className="storm-dot" />{r}</p>
      ))}

      <p className="step-line">② 시험범위를 한 줄로 적어 주세요 <span className="label">(선택)</span></p>
      <input
        ref={scopeRef}
        className={`scope-input${scopeHint && !scope.trim() ? " attn" : ""}`}
        value={scope}
        maxLength={limits.maxScopeChars}
        onChange={(e) => setScope(e.target.value)}
        placeholder="예: 기말고사, 3~7주차"
        aria-label="시험범위"
      />
      {scopeHint && !scope.trim() && <p className="warn-text small"><i className="storm-dot" />시험범위를 정하지 못했어요. 여기에 적고 다시 해석해 주세요.</p>}

      <details className="paste-more">
        <summary>계획서 텍스트도 붙여 넣기 (선택)</summary>
        <textarea className="paste-box" value={text} maxLength={limits.maxTextChars} onChange={(e) => setText(e.target.value)} placeholder="파일이 없거나 내용이 잘 안 읽히면 계획서 내용을 그대로 붙여 넣어 주세요" />
      </details>

      <div className="row" style={{ marginTop: 14, gap: 14 }}>
        <button className="primary" disabled={!canSubmit} onClick={submit}>{busy ? "읽는 중…" : "해석하기"}</button>
        {busy ? (
          <span className="reading"><i /><i /><i />서비스 AI가 계획서를 읽고 있어요 · 보통 2~5초, 큰 PDF는 더 걸려요</span>
        ) : (
          <span className="label">서비스 AI가 읽고, 저장 전에 형식을 확인해요</span>
        )}
      </div>
      {/* 구현 가정(#169): 파일이 Google(Gemini)로 전송된다는 안내 — 문구는 팀 확인 필요 */}
      {ai === "gemini" && <p className="label" style={{ marginTop: 10 }}>올린 파일은 읽기 위해 서비스 AI(Google Gemini)로 보내요. 원본 파일은 저장하지 않아요.</p>}
    </div>
  );
}
