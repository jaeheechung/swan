/**
 * 브라우저에서 API를 부르는 얇은 래퍼. 에러 응답 { error: { code, message, issues? } }를 ApiError로 바꿉니다.
 * TODO(프론트 파트): 로딩·재시도·캐시가 필요하면 데이터 패칭 방식 확정 후 교체
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly issues?: unknown,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? "UNKNOWN", e?.message ?? `요청 실패 (${res.status})`, e?.issues);
  }
  return data as T;
}

/** 에러를 화면에 보여줄 한 줄로 */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const issues = Array.isArray(e.issues)
      ? e.issues.map((i: { message?: string; path?: string }) => (i.path ? `${i.path}: ${i.message}` : i.message)).join(" / ")
      : "";
    return issues ? `${e.message} — ${issues}` : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}
