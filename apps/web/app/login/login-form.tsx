"use client";
// 로그인·가입 화면 (#87): 아이디 + 비밀번호. 가입은 팀에서 받은 가입 코드가 필요
import { type FormEvent, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { safeNext } from "@/lib/shared/auth-rules";

type Me = { user: { login_id: string } | null; login_required: boolean; signup: "closed" | "code" | "open" };

export default function LoginForm({ next }: { next: string | null }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [signup, setSignup] = useState<Me["signup"]>("closed");
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 화면 전체를 새로 열어 앞 사용자의 데이터가 남지 않게 함
  const go = () => window.location.replace(safeNext(next));

  useEffect(() => {
    api<Me>("/api/auth/me")
      .then((me) => {
        setSignup(me.signup);
        if (me.user) window.location.replace(safeNext(next));
      })
      .catch((e) => setError(errorText(e)));
  }, [next]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === "signup" && password !== again) return setError("비밀번호 두 칸이 서로 달라요");
    setBusy(true);
    setError(null);
    try {
      await api(`/api/auth/${mode}`, { method: "POST", body: { login_id: id, password, ...(mode === "signup" && signup === "code" ? { code } : {}) } });
      go();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  const swap = () => {
    setMode(mode === "login" ? "signup" : "login");
    setError(null);
  };

  return (
    <div className="page login">
      {/* eslint-disable-next-line @next/next/no-img-element -- 작은 정적 SVG */}
      <img src="/swan-wordmark-brush.svg" alt="SWAN" width={180} height={50} />
      <h1 className="sub-title">{mode === "login" ? "로그인" : "가입하기"}</h1>
      <form onSubmit={submit} className="login-form">
        <label>
          <span className="label">아이디</span>
          <input required autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={20} value={id} onChange={(e) => setId(e.target.value)} placeholder="영문·숫자·_ 4~20자" />
        </label>
        <label>
          <span className="label">비밀번호</span>
          <input required type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} minLength={mode === "signup" ? 8 : undefined} maxLength={72} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === "signup" ? "8자 이상" : undefined} />
        </label>
        {mode === "signup" && (
          <label>
            <span className="label">비밀번호 확인</span>
            <input required type="password" autoComplete="new-password" maxLength={72} value={again} onChange={(e) => setAgain(e.target.value)} />
          </label>
        )}
        {mode === "signup" && signup === "code" && (
          <label>
            <span className="label">가입 코드</span>
            <input required autoComplete="off" maxLength={100} value={code} onChange={(e) => setCode(e.target.value)} placeholder="SWAN 팀에서 받은 코드" />
          </label>
        )}
        {error && <p className="notice error" role="alert">{error}</p>}
        <button type="submit" className="primary lg" disabled={busy}>{mode === "login" ? "로그인" : "가입하고 시작"}</button>
      </form>
      {mode === "signup" && <p className="small muted">이메일을 받지 않아서 비밀번호를 잊으면 SWAN 팀에 알려 주셔야 다시 정할 수 있어요. 다른 곳에서 쓰는 비밀번호는 피해 주세요.</p>}
      {signup === "closed" ? (
        mode === "login" && <p className="small muted">지금은 가입을 받지 않아요.</p>
      ) : (
        <button type="button" className="ghost" disabled={busy} onClick={swap}>{mode === "login" ? "처음이에요 · 가입하기" : "이미 아이디가 있어요 · 로그인"}</button>
      )}
    </div>
  );
}
