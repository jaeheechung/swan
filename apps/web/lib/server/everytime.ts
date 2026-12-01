/**
 * 에브리타임 공개 시간표 읽기 (#209, F01 시간 조건). 서버 전용
 *
 * 학생이 붙여 넣은 공개 시간표 URL(https://everytime.kr/@식별자)에서 식별자를 꺼내, 에브리타임 웹이 쓰는
 * 공개 시간표 API(POST api.everytime.kr/find/timetable/table/friend)로 XML을 받아 수업 시간으로 바꿉니다.
 *
 * 구현 가정: 비공식 API — 응답 형식은 2026-11 기준 관찰 결과입니다.
 *   <subject><name value=…/><professor value=…/><time><data day="0" starttime="132" endtime="147" place=…/></time></subject>
 *   day 0 = 월요일 … 6 = 일요일, starttime·endtime은 자정부터 5분 단위. 없는(비공개·삭제) 시간표는 <response>-1</response>.
 *   형식이 바뀌어 읽지 못하면 EverytimeError("UPSTREAM", 502)로 알리고 저장하지 않습니다.
 * 외부 XML 라이브러리를 추가하지 않으려고 정규식으로 읽습니다 (속성 값의 XML 엔티티만 풀면 충분한 단순 구조).
 */
import type { ClassSlotInput } from "@swan/db";

export const EVERYTIME_API = "https://api.everytime.kr/find/timetable/table/friend";
/** 구현 가정: 에브리타임 응답 대기 상한 */
export const EVERYTIME_TIMEOUT_MS = 10_000;

export type EverytimeErrorCode = "INVALID_URL" | "NOT_FOUND" | "UPSTREAM";

/** INVALID_URL·NOT_FOUND는 400(학생이 고칠 수 있음), UPSTREAM은 502(에브리타임 응답 문제) */
export class EverytimeError extends Error {
  readonly status: number;
  constructor(
    readonly code: EverytimeErrorCode,
    message: string,
  ) {
    super(message);
    this.status = code === "UPSTREAM" ? 502 : 400;
  }
}

/**
 * URL(또는 식별자만) → 식별자. everytime.kr/@식별자 형식만 받음.
 * 예: "https://everytime.kr/@f2Edo2ZcHdZBjsvQfgC0", "everytime.kr/@abc", "@abc"
 */
export function parseEverytimeUrl(input: string): string {
  const text = input.trim();
  const m = text.match(/^(?:https?:\/\/)?(?:www\.)?everytime\.kr\/@([A-Za-z0-9]{6,40})\/?(?:[?#].*)?$/) ?? text.match(/^@([A-Za-z0-9]{6,40})$/);
  if (!m) throw new EverytimeError("INVALID_URL", "에브리타임 시간표 URL은 https://everytime.kr/@… 형식이어야 해요. 시간표 → 공유 → URL 복사로 받은 주소를 붙여 넣어 주세요");
  return m[1]!;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()]!,
  );

/** <tag ... name="value"> 에서 속성 하나 */
const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decode(m[1]!) : null;
};
/** <name value="…"/> 같은 자식 요소의 value */
const childValue = (body: string, child: string): string | null => {
  const m = body.match(new RegExp(`<${child}\\b[^>]*?\\svalue="([^"]*)"`));
  return m ? decode(m[1]!).trim() || null : null;
};

export interface EverytimeTimetable {
  /** 예: "2026년 2학기" */
  label: string | null;
  slots: ClassSlotInput[];
}

/**
 * 에브리타임 XML → 수업 시간. 요일은 저장 표현(0=일요일)으로 바꾸고 5분 단위를 분으로 바꿈.
 * 시간이 없는 과목(온라인·미정)은 건너뜀. 같은 과목·요일·시각이 겹쳐 나오면 한 번만.
 */
export function parseEverytimeXml(xml: string): EverytimeTimetable {
  if (/<response>\s*-1\s*<\/response>/.test(xml)) {
    throw new EverytimeError("NOT_FOUND", "시간표를 찾을 수 없어요. 시간표가 공개(전체 공개 또는 링크 공개)인지, URL이 맞는지 확인해 주세요");
  }
  const table = xml.match(/<table\b[^>]*>/);
  if (!table) throw new EverytimeError("UPSTREAM", "에브리타임 응답을 읽지 못했어요. 잠시 뒤 다시 시도해 주세요");
  const year = attr(table[0], "year");
  const semester = attr(table[0], "semester");
  const label = year && semester ? `${year}년 ${/^\d+$/.test(semester) ? `${semester}학기` : semester}` : null;

  const slots: ClassSlotInput[] = [];
  const seen = new Set<string>();
  for (const sm of xml.matchAll(/<subject\b[^>]*>([\s\S]*?)<\/subject>/g)) {
    const body = sm[1]!;
    const name = childValue(body, "name");
    if (!name) continue;
    const professor = childValue(body, "professor");
    const fallbackPlace = childValue(body, "place");
    for (const dm of body.matchAll(/<data\b[^>]*\/?>/g)) {
      const day = Number(attr(dm[0], "day"));
      const start = Number(attr(dm[0], "starttime"));
      const end = Number(attr(dm[0], "endtime"));
      if (![day, start, end].every(Number.isInteger) || day < 0 || day > 6 || start < 0 || end <= start || end > 288) continue;
      // 에브리타임 0=월 … 6=일 → 저장 표현 0=일 … 6=토
      const weekday = (day + 1) % 7;
      // 외부 데이터라 저장 한도(200자)를 넘으면 잘라 둠 (학생 입력 오류 400처럼 보이지 않게)
      const slot = { name: clip(name)!, professor: clip(professor), place: clip(attr(dm[0], "place")?.trim() || fallbackPlace), weekday, start_minute: start * 5, end_minute: end * 5 };
      const key = `${name}|${weekday}|${slot.start_minute}|${slot.end_minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
      slots.push(slot);
    }
  }
  slots.sort((a, b) => a.weekday - b.weekday || a.start_minute - b.start_minute);
  return { label, slots };
}

/** 저장 한도(ClassSlotInput 200자)에 맞춰 자름 */
const clip = (v: string | null | undefined, max = 200) => (v == null ? null : v.length > max ? `${v.slice(0, max - 1)}…` : v);

/** 공개 시간표 받기. fetchImpl은 테스트에서 바꿔 끼움 */
export async function fetchEverytimeTimetable(identifier: string, fetchImpl: typeof fetch = fetch): Promise<EverytimeTimetable> {
  let res: Response;
  try {
    res = await fetchImpl(EVERYTIME_API, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // 구현 가정: 웹 시간표 화면과 같은 출처 헤더 (없어도 응답하지만 브라우저 요청과 맞춤)
        origin: "https://everytime.kr",
        referer: "https://everytime.kr/",
        "user-agent": "Mozilla/5.0 (compatible; SWAN study planner)",
      },
      body: new URLSearchParams({ identifier, friendInfo: "true" }).toString(),
      signal: AbortSignal.timeout(EVERYTIME_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    throw new EverytimeError("UPSTREAM", "에브리타임에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요");
  }
  if (!res.ok) throw new EverytimeError("UPSTREAM", `에브리타임 응답 오류 (${res.status}). 잠시 뒤 다시 시도해 주세요`);
  // 본문을 읽다가 시간 초과·연결 끊김이 나도 500이 아니라 502(UPSTREAM)로 알림
  let xml: string;
  try {
    xml = await readLimited(res, EVERYTIME_MAX_BYTES);
  } catch (e) {
    if (e instanceof EverytimeError) throw e;
    throw new EverytimeError("UPSTREAM", "에브리타임 응답을 끝까지 받지 못했어요. 잠시 뒤 다시 시도해 주세요");
  }
  return parseEverytimeXml(xml);
}

/** 구현 가정: 시간표 XML은 수십 KB — 1MB를 넘으면 시간표가 아닌 응답으로 보고 끊음 */
const EVERYTIME_MAX_BYTES = 1_000_000;

async function readLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new EverytimeError("UPSTREAM", "에브리타임 응답이 너무 커요. 시간표 URL이 맞는지 확인해 주세요");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
