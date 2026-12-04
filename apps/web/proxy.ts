// 화면에 들어오기 전 확인 (#87, Next 16 proxy = 예전 middleware)
//  - 로그인이 필수인데 세션 쿠키가 없으면 /login으로 (홈은 서비스 소개 /about으로). 소개·개인정보처리방침·로그인 화면은 공개 (쿠키가 있는지만 빠르게 봄 — 진짜 확인은 API의 currentUserId())
//  - 다른 사이트에서 온 쓰기 요청(CSRF)은 API에 닿기 전에 403
import { type NextRequest, NextResponse } from "next/server";
import { crossSiteWrite, isPublicPage, loginRequired, SESSION_COOKIE } from "@/lib/shared/auth-rules";

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (pathname.startsWith("/api/")) {
    if (crossSiteWrite(req.method, req.headers.get("origin"), req.headers.get("host"))) {
      return NextResponse.json({ error: { code: "CROSS_SITE", message: "다른 사이트에서 온 요청은 받지 않습니다" } }, { status: 403 });
    }
    return NextResponse.next();
  }
  if (!isPublicPage(pathname) && loginRequired() && !req.cookies.get(SESSION_COOKIE)?.value) {
    // 처음 온 사람(홈)은 서비스 소개부터 보여 줌 — 소개 화면에 로그인 버튼이 있음
    if (pathname === "/") return NextResponse.redirect(new URL("/about", req.url));
    const url = new URL("/login", req.url);
    if (pathname !== "/") url.searchParams.set("next", pathname + search);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

// 정적 파일(그림·아이콘·_next)은 확인하지 않음
export const config = { matcher: ["/((?!_next/|.*\\.(?:svg|png|ico|jpg|webp|txt)$).*)"] };
