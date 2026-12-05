// 서비스 소개 (로그인 없이 공개). Google OAuth 심사의 "앱 홈페이지": 앱이 하는 일과 Google 데이터를 쓰는 이유를 설명하고
// 개인정보처리방침으로 연결해야 함. 로그인하지 않고 홈(/)에 오면 여기로 옴 (proxy.ts)
import type { Metadata } from "next";
import Link from "next/link";
import { Contact, contactEmail, PublicPage } from "../public-page";

export const metadata: Metadata = {
  title: "SWAN — 시험기간 공부 계획",
  description: "강의계획서를 올리면 시험일까지 공부할 것을 나눠 내 빈 시간에 놓아 주는 학습 계획 서비스",
};

export default async function AboutPage() {
  const email = await contactEmail();
  return (
    <PublicPage>
      <p className="eyebrow">Study With AI Navigator</p>
      <h1>시험기간 공부 계획, SWAN이 대신 짜 드려요</h1>
      <p className="lead">
        강의계획서를 올리면 시험범위를 단원으로 나누고, 시험일까지 배우기·떠올리기·복습할 일을 만들어
        내 빈 시간에 놓아 줍니다. 공부하고 나면 얼마나 했는지만 적으세요. 남은 양에 맞춰 계획을 다시 짜 줍니다.
      </p>
      <p>
        <Link href="/login" className="btn primary lg">Google 계정으로 시작하기</Link>
      </p>

      <h2>이렇게 써요</h2>
      <ol className="public-steps">
        <li><strong>과목과 시험일 입력</strong> — 시험 보는 과목과 날짜·시각을 적습니다.</li>
        <li><strong>학습 자료 올리기</strong> — 강의계획서 파일이나 텍스트를 올리면 서비스 AI가 시험범위의 단원을 정리합니다.</li>
        <li><strong>공부할 수 있는 시간 알려 주기</strong> — 요일별 공부 시간을 칠하거나, 에브리타임 시간표·Google 캘린더(선택)에서 수업과 일정을 불러옵니다.</li>
        <li><strong>계획 받기</strong> — 시험일까지 해야 할 일이 1시간 이하 단위로 나뉘어 빈 시간에 놓입니다.</li>
        <li><strong>공부하고 기록하기</strong> — 타이머로 공부하고 몇 % 했는지 적으면, 남은 일을 다시 배치합니다.</li>
      </ol>

      <h2>Google 계정 정보는 이렇게 써요</h2>
      <ul>
        <li>
          <strong>Google 로그인</strong>: 이메일 주소와 Google 계정 고유 번호만 받아 내 계정을 알아보는 데 씁니다.
          비밀번호는 받지 않습니다.
        </li>
        <li>
          <strong>Google 캘린더 연결(선택, 읽기 전용)</strong>: 원하는 사람만 연결합니다. 기본 캘린더 일정의 시작·종료 시각과 제목을 읽어
          그 시간을 피해 공부 시간을 놓고, 왜 그 시간이 비어 있지 않은지 내 주간 일정에 보여 주는 데만 씁니다. 캘린더에 일정을 만들거나 고치지 않습니다.
        </li>
        <li>Google에서 받은 정보는 광고에 쓰거나 팔지 않고, 서비스 AI(Gemini)에도 보내지 않습니다.</li>
      </ul>
      <p>
        자세한 내용은 <Link href="/privacy">개인정보처리방침</Link>에 있습니다.
      </p>

      <h2>지금은 사용자 테스트 중이에요</h2>
      <p>
        SWAN은 대학생 연구 프로젝트(UGRP)로 만들고 있으며, 지금은 초대받은 참가자만 가입할 수 있습니다. 문의: <Contact email={email} />
      </p>

      <section className="public-en" lang="en">
        <h2>About SWAN (English)</h2>
        <p>
          SWAN (Study With AI Navigator) is a study planner for university exam periods. Students upload their course syllabus;
          SWAN organizes the exam scope into study units, creates learning, recall and review tasks up to each exam date, and places
          them into the student&apos;s free time. After each session the student records how much they completed, and SWAN replans the rest.
        </p>
        <p>
          Google Sign-In is used only to identify the student&apos;s account (email address and Google account ID).
          Google Calendar access is optional and read-only: SWAN reads the start time, end time and title of events on the primary
          calendar only to avoid scheduling study time during those events and to show the student, in their own weekly schedule,
          why a time slot is unavailable. SWAN never creates or modifies calendar events.
          Data received from Google is not used for advertising, is not sold, and is not sent to SWAN&apos;s AI service (Gemini).
          See our <Link href="/privacy">Privacy Policy</Link>. Contact: <Contact email={email} />
        </p>
      </section>
    </PublicPage>
  );
}
