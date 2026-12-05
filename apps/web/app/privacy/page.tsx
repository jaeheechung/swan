// 개인정보처리방침 (로그인 없이 공개). Google OAuth 심사가 요구하는 개인정보처리방침이며, 사용자 테스트 참가자 안내에도 씀.
// 내용은 코드가 실제로 저장·전송하는 것과 같아야 함 — 저장 항목(packages/db/prisma/schema.prisma)이나 외부 전송(서비스 AI 등)을
// 바꾸면 이 문서도 함께 고칠 것.
// TODO(백엔드 파트): 팀이 내용을 확정하고 시행일을 정해야 함 (아래 구현 가정 값 포함). 확정 전에는 참가자에게 열지 않음
import type { Metadata } from "next";
import Link from "next/link";
import { Contact, contactEmail, PublicPage } from "../public-page";

export const metadata: Metadata = { title: "개인정보처리방침 — SWAN", description: "SWAN이 수집하는 정보와 쓰는 방법" };

// 구현 가정: 사용자 테스트가 끝나고 분석에 필요한 기간. 팀이 연구 계획에 맞춰 확정
const RETENTION_DAYS = 30;
// 구현 가정: 확정 전 초안. 시행일은 참가자에게 열 때 정함
const EFFECTIVE_DATE = "초안 (시행일 미정)";

export default async function PrivacyPage() {
  const email = await contactEmail();
  return (
    <PublicPage>
      <p className="eyebrow">SWAN · {EFFECTIVE_DATE}</p>
      <h1>개인정보처리방침</h1>
      <p className="lead">
        SWAN 팀(대학생 연구 프로젝트 UGRP)은 SWAN을 쓰는 분의 정보를 아래와 같이 모으고 씁니다. 서비스에 꼭 필요한 정보만 받고,
        광고에 쓰거나 다른 곳에 팔지 않습니다.
      </p>

      <h2>1. 모으는 정보</h2>
      <table className="public-table">
        <thead>
          <tr><th>구분</th><th>항목</th><th>언제</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>계정</td>
            <td>Google 계정 고유 번호, 이메일 주소</td>
            <td>Google로 로그인할 때</td>
          </tr>
          <tr>
            <td>학습 정보</td>
            <td>
              과목 이름, 시험 날짜·시각, 시험범위와 단원, 붙여 넣은 학습 자료 원문, 공부 가능한 시간, 직접 적은 불가 시간, 계획과 할 일,
              타이머 기록, 수행률, 메모
            </td>
            <td>서비스를 쓰는 동안 직접 입력할 때</td>
          </tr>
          <tr>
            <td>업로드한 파일</td>
            <td>파일 이름·형식·크기와 같은 파일인지 확인하는 값(해시). <strong>파일 내용은 저장하지 않습니다.</strong></td>
            <td>강의계획서 파일을 올릴 때</td>
          </tr>
          <tr>
            <td>에브리타임 시간표 (선택)</td>
            <td>공개 시간표 주소, 수업 이름·장소·교수·요일·시간</td>
            <td>시간표를 불러올 때</td>
          </tr>
          <tr>
            <td>Google 캘린더 (선택, 읽기 전용)</td>
            <td>
              기본 캘린더 일정의 시작·종료 시각, 제목, 일정 식별자, 연결한 계정의 이메일, 캘린더를 읽기 위한 접근 토큰(암호화해 저장)
            </td>
            <td>캘린더를 연결하고 동기화할 때</td>
          </tr>
          <tr>
            <td>자동으로 남는 기록</td>
            <td>
              로그인 상태 유지용 쿠키(서버에는 쿠키 값 대신 변환한 값만 저장), 서비스 AI 호출 기록(단계·시각·소요 시간·성공 여부·사용량 — 보낸 내용은 남기지 않음),
              서버 오류 기록(화면 경로·시각·오류 종류)
            </td>
            <td>서비스를 쓰는 동안</td>
          </tr>
        </tbody>
      </table>

      <h2>2. 쓰는 곳</h2>
      <ul>
        <li>내 계정을 알아보고 다른 기기에서도 내 계획을 이어 보게 하기</li>
        <li>학습 자료에서 시험범위의 단원을 정리하고, 시험일까지의 계획을 만들어 공부 가능한 시간에 놓기</li>
        <li>수업·캘린더 일정과 겹치지 않게 계획을 짜고, 그 일정을 내 주간 일정에 보여 주고, 기록에 맞춰 다시 짜기</li>
        <li>오류를 찾아 고치고, 서비스 AI 사용량을 사람별 한도 안으로 관리하기</li>
        <li>사용자 테스트 결과 분석 — 이름·이메일을 빼고 가명으로 바꾼 학습 기록만 씁니다</li>
      </ul>

      <h2>3. Google 사용자 데이터</h2>
      <p>
        SWAN은 Google 로그인으로 받은 정보와 Google 캘린더에서 읽은 정보를 위 2번의 서비스 기능에만 씁니다.
        캘린더는 읽기만 하고 일정을 만들거나 고치지 않습니다. Google에서 받은 정보는 광고에 쓰지 않고, 팔거나 다른 곳에 넘기지 않으며,
        서비스 AI(Gemini)에도 보내지 않습니다. 사람이 직접 들여다보는 일은 본인이 요청했을 때, 보안·오류 대응에 꼭 필요할 때,
        법에서 요구할 때로 한정합니다.
      </p>
      <p>
        SWAN의 Google API 정보 사용과 전송은 Limited Use 요구 사항을 포함한{" "}
        <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer">Google API 서비스 사용자 데이터 정책</a>을 따릅니다.
      </p>

      <h2>4. 밖으로 보내는 정보 (처리 위탁)</h2>
      <table className="public-table">
        <thead>
          <tr><th>받는 곳</th><th>보내는 정보</th><th>이유</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>Google (Gemini API)</td>
            <td>과목 이름, 붙여 넣은 학습 자료, 업로드한 강의계획서 파일, 적은 시험범위</td>
            <td>학습 자료에서 단원을 정리하기 위해</td>
          </tr>
          <tr>
            <td>Supabase</td>
            <td>위 1번의 저장 정보</td>
            <td>데이터베이스 (서울 리전)</td>
          </tr>
          <tr>
            <td>Vercel</td>
            <td>서비스를 쓰는 동안 오가는 요청</td>
            <td>웹 서비스 운영 (서울 리전에서 실행)</td>
          </tr>
          <tr>
            <td>Google (로그인·캘린더 API)</td>
            <td>로그인·캘린더 연결 요청</td>
            <td>Google 로그인과 캘린더 읽기</td>
          </tr>
        </tbody>
      </table>
      {/* TODO(백엔드 파트): Gemini API 등급(무료·유료)을 정한 뒤 그 약관대로 고칠 것. 무료 등급은 입력 내용이 Google의 서비스 개선에 쓰일 수 있어 그 사실을 적어야 함 (#164) */}
      <p className="small muted">Gemini API로 보낸 내용은 Google의 Gemini API 약관에 따라 처리됩니다.</p>

      <h2>5. 보관 기간과 파기</h2>
      <ul>
        <li>모은 정보는 사용자 테스트가 끝나고 {RETENTION_DAYS}일 안에 지웁니다. 분석용 가명 기록은 연구가 끝나면 지웁니다.</li>
        <li>계정 삭제를 요청하면 계정과 모든 학습 정보를 바로 지우고, 캘린더를 연결했다면 Google에도 접근 권한 취소를 요청합니다. 데이터베이스 백업에 남은 사본은 백업 보관 기간이 지나면 함께 사라집니다.</li>
        <li>캘린더 연결을 해제하면 캘린더에서 읽은 일정과 접근 토큰을 지우고, Google에도 접근 권한 취소를 요청합니다.</li>
        <li>로그인 상태는 30일 동안 유지되고, 로그아웃하면 바로 끝납니다.</li>
      </ul>

      <h2>6. 내 정보에 대한 권리</h2>
      <p>
        내 정보를 보거나, 고치거나, 지워 달라고 요청할 수 있습니다. 아래 연락처로 알려 주시면 확인 후 처리합니다.
        Google 계정 설정의 <a href="https://myaccount.google.com/connections" rel="noopener noreferrer">서드 파티 연결</a>에서 SWAN의 접근 권한을 직접 끊을 수도 있습니다.
      </p>

      <h2>7. 쿠키</h2>
      <p>로그인 상태를 유지하는 쿠키만 씁니다. 광고·방문 분석 쿠키는 쓰지 않습니다.</p>

      <h2>8. 안전하게 지키는 방법</h2>
      <ul>
        <li>모든 연결은 암호화(HTTPS)합니다.</li>
        <li>Google 캘린더 접근 토큰은 암호화해 저장합니다.</li>
        <li>데이터베이스는 SWAN 운영 팀만 접근할 수 있습니다.</li>
      </ul>

      <h2>9. 문의</h2>
      <p>
        개인정보 관련 문의: <Contact email={email} />
      </p>
      <p className="small muted">
        내용이 바뀌면 이 화면에 시행일과 함께 알립니다. <Link href="/about">SWAN 소개로 돌아가기</Link>
      </p>

      <section className="public-en" lang="en">
        <h2>Privacy Policy (English summary)</h2>
        <p>
          <strong>What we collect.</strong> Google account ID and email address (Sign-In); study data you enter (courses, exam dates,
          study units, pasted study materials, available hours, plans, timer records, progress and notes); metadata of uploaded syllabus
          files (name, type, size, hash — file contents are not stored); optionally, your Everytime timetable; optionally and read-only,
          the start time, end time, title and ID of events on your primary Google Calendar, plus an encrypted access token; a login
          session cookie, AI usage logs without content, and server error logs.
        </p>
        <p>
          <strong>How we use it.</strong> To identify your account, organize your study materials into units, build and reschedule your
          study plan around your classes and calendar events, fix errors, enforce per-user AI limits, and analyze the user study using
          pseudonymized study records only.
        </p>
        <p>
          <strong>Google user data.</strong> Data received from Google APIs is used only to provide the features above. Calendar access is
          read-only; SWAN never creates or modifies events. Google user data is not used for advertising, is not sold or transferred to
          others, and is not sent to our AI service (Gemini). Humans read it only with your consent, for security or bug investigation, or
          when required by law. SWAN&apos;s use and transfer of information received from Google APIs will adhere to the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer">Google API Services User Data Policy</a>,
          including the Limited Use requirements.
        </p>
        <p>
          <strong>Processors.</strong> Google Gemini API (course names, pasted study materials, uploaded syllabus files and exam scope, to
          extract study units), Supabase (database, Seoul region), Vercel (hosting, Seoul region), Google Sign-In and Calendar APIs.
        </p>
        <p>
          <strong>Retention and deletion.</strong> Data is deleted within {RETENTION_DAYS} days after the user study ends. On request we delete your
          account and all study data immediately; copies in database backups expire with the backup retention period. Disconnecting
          Google Calendar deletes the imported events and tokens and revokes access at Google. You can also remove SWAN&apos;s access in
          your Google Account settings.
        </p>
        <p>
          <strong>Contact.</strong> <Contact email={email} />
        </p>
      </section>
    </PublicPage>
  );
}
