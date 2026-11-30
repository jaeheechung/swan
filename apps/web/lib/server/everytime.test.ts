/** 에브리타임 공개 시간표 읽기 (#209) — URL·XML 파싱. 네트워크 없음 */
import { describe, expect, it, vi } from "vitest";
import { EverytimeError, fetchEverytimeTimetable, parseEverytimeUrl, parseEverytimeXml } from "./everytime";

// 실제 응답 형식을 본뜬 예시 (개인 시간표가 아닌 가짜 과목)
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<response>
  <table year="2026" semester="2" status="1" identifier="abcDEF123456">
    <subject id="1">
      <internal value="FIN101-01"/>
      <name value="금융공학 &amp; 리스크"/>
      <professor value="김교수"/>
      <time value="월, 수 / 11:00 ~ 12:15 / 공학관 [302호]">
        <data day="0" starttime="132" endtime="147" place="공학관 [302호]"/>
        <data day="2" starttime="132" endtime="147" place="공학관 [302호]"/>
      </time>
      <place value=""/>
    </subject>
    <subject id="2">
      <name value="품질경영"/>
      <professor value=""/>
      <time value="금 / 09:30 ~ 12:15">
        <data day="4" starttime="114" endtime="147" place=""/>
        <data day="4" starttime="114" endtime="147" place=""/>
      </time>
      <place value="제4공학관"/>
    </subject>
    <subject id="3">
      <name value="온라인 강의"/>
      <time value=""></time>
    </subject>
  </table>
  <primaryTables><primaryTable year="2026" semester="겨울" identifier="x"/></primaryTables>
</response>`;

describe("parseEverytimeUrl", () => {
  it.each([
    ["https://everytime.kr/@f2Edo2ZcHdZBjsvQfgC0", "f2Edo2ZcHdZBjsvQfgC0"],
    ["everytime.kr/@abcDEF123456/", "abcDEF123456"],
    ["  https://www.everytime.kr/@abcDEF123456?ref=share ", "abcDEF123456"],
    ["@abcDEF123456", "abcDEF123456"],
  ])("%s → 식별자", (url, id) => expect(parseEverytimeUrl(url)).toBe(id));

  it.each(["https://example.com/@abcDEF123456", "everytime.kr/timetable", "abc", "https://everytime.kr/@ab"])("%s → 400 INVALID_URL", (url) => {
    expect(() => parseEverytimeUrl(url)).toThrow(EverytimeError);
    try {
      parseEverytimeUrl(url);
    } catch (e) {
      expect((e as EverytimeError).code).toBe("INVALID_URL");
      expect((e as EverytimeError).status).toBe(400);
    }
  });
});

describe("parseEverytimeXml", () => {
  it("요일(0=월 → 0=일)·5분 단위를 분으로, 엔티티를 풀고 중복·시간 없는 과목은 뺀다", () => {
    const t = parseEverytimeXml(XML);
    expect(t.label).toBe("2026년 2학기");
    expect(t.slots).toEqual([
      { name: "금융공학 & 리스크", professor: "김교수", place: "공학관 [302호]", weekday: 1, start_minute: 660, end_minute: 735 },
      { name: "금융공학 & 리스크", professor: "김교수", place: "공학관 [302호]", weekday: 3, start_minute: 660, end_minute: 735 },
      { name: "품질경영", professor: null, place: "제4공학관", weekday: 5, start_minute: 570, end_minute: 735 },
    ]);
  });

  it("없는·비공개 시간표(-1)는 400 NOT_FOUND, 알 수 없는 응답은 502 UPSTREAM", () => {
    expect(() => parseEverytimeXml('<?xml version="1.0"?><response>-1</response>')).toThrow(expect.objectContaining({ code: "NOT_FOUND", status: 400 }));
    expect(() => parseEverytimeXml("<html>점검 중</html>")).toThrow(expect.objectContaining({ code: "UPSTREAM", status: 502 }));
  });

  it("일요일 수업(day=6)은 저장 표현 0", () => {
    const t = parseEverytimeXml(`<response><table year="2026" semester="여름"><subject><name value="일요특강"/><time><data day="6" starttime="120" endtime="132"/></time></subject></table></response>`);
    expect(t.label).toBe("2026년 여름");
    expect(t.slots[0]).toMatchObject({ weekday: 0, start_minute: 600, end_minute: 660 });
  });
});

describe("fetchEverytimeTimetable", () => {
  it("식별자를 form으로 보내고 응답 XML을 읽는다", async () => {
    const fetchImpl = vi.fn(async () => new Response(XML, { status: 200 }));
    const t = await fetchEverytimeTimetable("abcDEF123456", fetchImpl as unknown as typeof fetch);
    expect(t.slots).toHaveLength(3);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.everytime.kr/find/timetable/table/friend");
    expect(init.method).toBe("POST");
    expect(String(init.body)).toBe("identifier=abcDEF123456&friendInfo=true");
  });

  it("연결 실패·HTTP 오류는 502 UPSTREAM", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(fetchEverytimeTimetable("abcDEF123456", down as unknown as typeof fetch)).rejects.toMatchObject({ code: "UPSTREAM", status: 502 });
    const err = vi.fn(async () => new Response("", { status: 503 }));
    await expect(fetchEverytimeTimetable("abcDEF123456", err as unknown as typeof fetch)).rejects.toMatchObject({ code: "UPSTREAM" });
  });
});

describe("fetchEverytimeTimetable 본문 읽기 (#215 리뷰)", () => {
  const ok = (body: BodyInit) => vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

  it("헤더 뒤 본문을 읽다가 끊기면 500이 아니라 502 UPSTREAM", async () => {
    const broken = new ReadableStream({ start(c) { c.error(new Error("socket hang up")); } });
    await expect(fetchEverytimeTimetable("abcDEF123456", ok(broken))).rejects.toMatchObject({ code: "UPSTREAM", status: 502 });
  });

  it("1MB를 넘는 응답은 시간표가 아닌 것으로 보고 502", async () => {
    await expect(fetchEverytimeTimetable("abcDEF123456", ok("x".repeat(1_000_001)))).rejects.toMatchObject({ code: "UPSTREAM" });
  });

  it("200자를 넘는 과목명·강의실은 잘라 저장 한도에 맞춘다 (학생 입력 오류 400처럼 보이지 않게)", () => {
    const long = "가".repeat(250);
    const xml = `<response><table year="2026" semester="2"><subject><name value="${long}"/><professor value="교수"/><time><data day="0" starttime="132" endtime="147" place="${long}"/></time></subject></table></response>`;
    const [slot] = parseEverytimeXml(xml).slots;
    expect(slot!.name).toHaveLength(200);
    expect(slot!.name.endsWith("…")).toBe(true);
    expect(slot!.place).toHaveLength(200);
  });
});
