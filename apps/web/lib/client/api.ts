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

/** body는 JSON으로, form(FormData, 파일 업로드)은 multipart로 보냄 (content-type은 브라우저가 경계값과 함께 붙임) */
export async function api<T>(path: string, init?: { method?: string; body?: unknown; form?: FormData }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
    body: init?.form ?? (init?.body === undefined ? undefined : JSON.stringify(init.body)),
    cache: "no-store",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    // 로그인이 풀렸으면(만료·로그아웃) 로그인 화면으로, 로그인 뒤 이 화면으로 돌아옴 (#87)
    if (res.status === 401 && e?.code === "UNAUTHENTICATED" && window.location.pathname !== "/login") {
      // 컴포넌트 밖(라우터 없음)이고, 로그인 상태가 바뀌므로 화면을 새로 불러오는 게 맞음
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    }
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
