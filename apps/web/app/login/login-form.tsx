"use client";
// 로그인 화면 (#261): Google 계정으로만. 처음이면 가입 코드(초대 링크로 오면 채워져 있음)
// 카카오톡·에브리타임 같은 앱 안 브라우저에서는 Google이 로그인을 막으므로 먼저 외부 브라우저로 열게 함
import { type FormEvent, useEffect, useState } from "react";
import { api, ApiError, errorText } from "@/lib/client/api";
import { inAppBrowser, LOGIN_ERROR_TEXT, type LoginErrorCode, safeNext } from "@/lib/shared/auth-rules";

type Me = { user: { email: string } | null; configured: boolean; signup: "closed" | "code" | "open" | "full" };
/** 시도한 코드를 브라우저 탭에만 잠깐 둠 (Google에 다녀온 뒤 다시 적지 않게) */
const CODE_KEY = "swan.signup_code";
const remembered = () => {
  try {
    return sessionStorage.getItem(CODE_KEY) ?? "";
  } catch {
    return "";
  }
};

export default function LoginForm({ next, code: invited, error: failed, errorRef }: { next: string | null; code: string; error: LoginErrorCode | null; errorRef: string | null }) {
  const [me, setMe] = useState<Me | null>(null);
  const [code, setCode] = useState(invited);
  const [app, setApp] = useState<ReturnType<typeof inAppBrowser>>(null);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(failed && `${LOGIN_ERROR_TEXT[failed]}${errorRef ? ` (오류 번호 ${errorRef})` : ""}`);

  useEffect(() => {
    setApp(inAppBrowser(navigator.userAgent));
    if (!invited) setCode(remembered());
    api<Me>("/api/auth/me")
      .then((r) => {
        if (r.user) window.location.replace(safeNext(next));
        else setMe(r);
      })
      .catch((e) => setError(errorText(e)));
    // 뒤로 가기로 돌아오면(bfcache) 버튼이 눌린 채 남지 않게
    const back = () => setBusy(false);
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [next, invited]);

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const given = me?.signup === "code" ? code.trim() : "";
      const { url } = await api<{ url: string }>("/api/auth/google/start", { method: "POST", body: { next, ...(given ? { code: given } : {}) } });
      try {
        sessionStorage.setItem(CODE_KEY, given);
      } catch {
        // 저장소를 막은 브라우저: 기억하지 않을 뿐
      }
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorText(err));
      setBusy(false);
    }
  };

  /** 외부 브라우저로 열 주소 (가입 코드 포함, 지난 오류는 뺌) */
  const here = () => {
    const u = new URL("/login", window.location.origin);
    if (code.trim()) u.searchParams.set("code", code.trim());
    if (next) u.searchParams.set("next", next);
    return u.toString();
  };
  const openOutside = () => {
    const u = here();
    if (app === "kakaotalk") window.location.href = `kakaotalk://web/openExternal?url=${encodeURIComponent(u)}`;
    else window.location.href = `intent://${u.replace(/^https?:\/\//, "")}#Intent;scheme=${window.location.protocol.replace(":", "")};action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`;
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(here());
      setCopied("yes");
    } catch {
      setCopied("failed"); // 앱 안 브라우저가 복사를 막음 → 주소를 보여 줘 직접 복사하게
    }
  };

  return (
    <div className="page login">
      {/* eslint-disable-next-line @next/next/no-img-element -- 작은 정적 SVG */}
      <img src="/swan-wordmark-brush.svg" alt="SWAN" width={180} height={50} />
      <h1 className="sub-title">시험기간 공부 계획, 돌 하나씩</h1>
      {app ? (
        <div className="login-form">
          <p className="notice">지금은 <strong>앱 안의 브라우저</strong>예요. Google이 여기서는 로그인을 막고 있어서 Safari나 Chrome에서 열어야 해요.</p>
          {app !== "ios" && <button type="button" className="primary lg" onClick={openOutside}>다른 브라우저로 열기</button>}
          <button type="button" className={app === "ios" ? "primary lg" : "ghost"} onClick={() => void copy()}>{copied === "yes" ? "주소를 복사했어요" : "주소 복사하기"}</button>
          {copied === "failed" && <input readOnly aria-label="로그인 주소" value={here()} onFocus={(e) => e.currentTarget.select()} />}
          <p className="small muted">버튼이 안 되면 화면의 ⋯ 또는 공유 버튼에서 “다른 브라우저로 열기”(Safari로 열기)를 누르거나, 복사한 주소를 Safari·Chrome에 붙여 넣어 주세요.</p>
          <button type="button" className="link-btn" onClick={() => setApp(null)}>이미 Safari·Chrome이에요</button>
        </div>
      ) : (
        <form onSubmit={start} className="login-form">
          {me?.signup === "code" && (
            <label>
              <span className="label">가입 코드 · 처음 한 번만</span>
              <input autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={100} value={code} onChange={(e) => setCode(e.target.value)} placeholder="이미 가입했으면 비워 두세요" />
            </label>
          )}
          {error && <p className="notice error" role="alert">{error}</p>}
          <button type="submit" className="primary lg" disabled={busy || !me || !me.configured}>{busy ? "Google로 이동하는 중…" : "Google 계정으로 계속하기"}</button>
          {me && !me.configured && <p className="small muted">{LOGIN_ERROR_TEXT.LOGIN_NOT_CONFIGURED}</p>}
          {me?.signup === "full" && <p className="small muted">베타 인원이 모두 찼어요. 이미 가입한 분은 그대로 로그인할 수 있어요.</p>}
          {me?.signup === "closed" && <p className="small muted">지금은 새 가입을 받지 않아요. 이미 가입한 분은 로그인할 수 있어요.</p>}
          <p className="small muted">비밀번호는 받지 않아요. Google에서 이메일과 계정 번호만 받아, 다른 기기에서도 내 계획을 이어 보는 데 써요. 캘린더는 나중에 원할 때 따로 연결해요.</p>
          <p className="small muted">
            <a href="/about">SWAN 소개</a> · <a href="/privacy">개인정보처리방침</a>
          </p>
        </form>
      )}
    </div>
  );
}
