/**
 * 모든 응답에 붙이는 보안 헤더 (#282, next.config.ts의 headers()).
 *
 * CSP는 깨뜨리지 않는 범위만 강제함:
 *  - Next는 하이드레이션용 인라인 스크립트를 넣으므로 script-src를 좁히려면 요청마다 nonce가 필요함(정적 화면이 모두 동적이 됨).
 *  - Google 로그인은 화면 이동(리디렉션)이라 CSP가 막지 않지만, form-action은 브라우저마다 리디렉션까지 검사해 넣지 않음.
 * 구현 가정: 지금은 frame-ancestors·base-uri·object-src만. script-src·style-src는 nonce 도입을 정할 때 Report-Only로 먼저 확인
 */
export const CONTENT_SECURITY_POLICY = ["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'"].join("; ");

/**
 * 쓰지 않는 브라우저 기능은 막음. 클립보드 복사(프롬프트·로그인 링크)는 기본 허용이라 그대로 둠
 * 구현 가정: 카메라·마이크·위치·결제·USB·관심사 기반 광고(Topics)를 쓰는 화면이 없음
 */
export const PERMISSIONS_POLICY = ["camera=()", "microphone=()", "geolocation=()", "payment=()", "usb=()", "browsing-topics=()"].join(", ");

export const SECURITY_HEADERS: { key: string; value: string }[] = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  // CSP frame-ancestors를 모르는 오래된 브라우저용 (클릭재킹 방지)
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // 다른 사이트로는 주소(경로·쿼리의 가입 코드 등) 없이 출처만 보냄
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: PERMISSIONS_POLICY },
];
