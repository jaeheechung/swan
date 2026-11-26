// 돌탑 선화 디자인의 돌 그림 (docs/design/stone). 공부 블록 하나 = 돌 하나.
// 공부한 만큼 위에서부터 빗금이 차 내려오고(돌), 과목은 돌의 바탕색으로 구분합니다. 뽀모도로 타이머만 시계 방향.
import { type CSSProperties, type ReactNode, useId } from "react";

/**
 * 삼각함수 값을 소수 6자리로 맞춤. 서버(Node)와 브라우저의 Math.sin·cos가 마지막 자리에서 달라
 * 서버에서 그린 SVG 좌표와 브라우저 좌표가 어긋나는(하이드레이션 불일치) 것을 막음
 */
const cos = (a: number) => Math.round(Math.cos(a) * 1e6) / 1e6;
const sin = (a: number) => Math.round(Math.sin(a) * 1e6) / 1e6;

export const INK = "#4a4038";
const HATCH = "#70604f";
const MOSS = "#d4dfb6";
const SPROUT = "#f0f5e1";
const NEUTRAL = "#ebe5d7";
const STORM = "#808da0";

/** 문자열 → 32비트 시드 (같은 블록은 늘 같은 돌 모양) */
export function hashSeed(str: string): number {
  let h = 2166136261;
  for (const ch of str) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 살짝 울퉁불퉁한 조약돌 윤곽 */
export function pebblePath(cx: number, cy: number, rx: number, ry: number, seed: number): string {
  const r = rng(seed);
  const n = 8;
  const off = r() * Math.PI * 2;
  const p: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = off + (i / n) * Math.PI * 2;
    const k = 1 + (r() - 0.5) * 0.11;
    p.push([cx + cos(a) * rx * k, cy + sin(a) * ry * k]);
  }
  const f = (v: number) => v.toFixed(1);
  let d = `M${f(p[0]![0])},${f(p[0]![1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = p[(i - 1 + n) % n]!, p1 = p[i]!, p2 = p[(i + 1) % n]!, p3 = p[(i + 2) % n]!;
    d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
  }
  return `${d}Z`;
}

/**
 * 블록 돌 윤곽. 원을 잡아 늘린 타원처럼 보이지 않게 실제 조약돌처럼 그림:
 * - 길수록 옆면이 살짝 평평해짐 (초타원)
 * - 한쪽 끝이 조금 더 통통함 (달걀꼴), 몇 도 기울어짐, 둘레가 조금씩 울퉁불퉁함
 * 모양은 시드로 정해져서 같은 블록은 늘 같은 돌
 */
function stonePath(cx: number, cy: number, rx: number, ry: number, seed: number): string {
  const r = rng(seed ^ 0x5bd1e995);
  const long = Math.max(rx, ry) / Math.min(rx, ry); // 1 = 동그라미
  const vertical = ry > rx;
  const p = 2 + Math.min(0.45, (long - 1) * 0.4); // 초타원 지수: 길수록 옆면이 조금 평평 (너무 네모나지 않게)
  const egg = (r() < 0.5 ? -1 : 1) * (0.08 + r() * 0.1) * Math.min(1, long - 0.6); // 한쪽 끝을 통통하게
  const tilt = ((r() - 0.5) * 10 * Math.min(1, long - 1 + 0.3) * Math.PI) / 180; // 몇 도 기울기
  const n = 12;
  const off = r() * Math.PI * 2;
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = off + (i / n) * Math.PI * 2;
    const c = cos(a);
    const sn = sin(a);
    let x = Math.sign(c) * Math.abs(c) ** (2 / p) * rx;
    let y = Math.sign(sn) * Math.abs(sn) ** (2 / p) * ry;
    // 달걀꼴: 긴 축을 따라 한쪽 끝의 폭을 넓힘
    if (vertical) x *= 1 + egg * (y / ry);
    else y *= 1 + egg * (x / rx);
    const k = 1 + (r() - 0.5) * 0.08;
    x *= k;
    y *= k;
    pts.push([cx + x * cos(tilt) - y * sin(tilt), cy + x * sin(tilt) + y * cos(tilt)]);
  }
  const f = (v: number) => v.toFixed(1);
  let d = `M${f(pts[0]![0])},${f(pts[0]![1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]!, p1 = pts[i]!, p2 = pts[(i + 1) % n]!, p3 = pts[(i + 2) % n]!;
    d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
  }
  return `${d}Z`;
}

/** 중심에서 12시부터 시계 방향으로 ratio만큼의 부채꼴 (돌 밖으로 넉넉히 그리고 돌 모양으로 자름) */
function wedgePath(cx: number, cy: number, R: number, ratio: number): string {
  const a0 = -Math.PI / 2;
  const a1 = a0 + ratio * 2 * Math.PI;
  const large = ratio > 0.5 ? 1 : 0;
  return `M${cx},${cy} L${cx + R * cos(a0)},${cy + R * sin(a0)} A${R},${R} 0 ${large} 1 ${cx + R * cos(a1)},${cy + R * sin(a1)} Z`;
}

const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "");

function Hatch({ id, gap, width }: { id: string; gap: number; width: number }) {
  return (
    <pattern id={id} width={gap} height={gap} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1={0} y1={0} x2={0} y2={gap} stroke={HATCH} strokeWidth={width} />
    </pattern>
  );
}

export interface StoneProps {
  /** 돌을 식별하는 값 (모양 시드) */
  seed: string;
  /** 짧은 쪽 지름(px). 긴 쪽은 minutes에 따라 늘어남 */
  size?: number;
  /** 수행한 비율 0~1. 1이어도 '완료' 판정은 잔여율로 따로 함 */
  fill: number;
  /** 블록 길이(분). 20분이면 동그랗고, 10분마다 조금씩 길쭉해짐 (80분까지) */
  minutes?: number | null;
  /** 눕힌 돌 (돌탑·날짜 기둥처럼 쌓을 때). 기본은 세운 돌 */
  lie?: boolean;
  /** 길쭉한 정도를 직접 정함 (1 = 동그라미). 타임라인처럼 시간에 비례해 그릴 때. 주면 minutes보다 우선 */
  stretch?: number;
  /** 과목 색 */
  color?: string;
  /** 지금 하는 블록 */
  focus?: boolean;
  /** 이어할 메모가 있음 */
  memo?: boolean;
  /** 보류 (삭제 아님) */
  hold?: boolean;
  /** 수행 기록 필요 */
  unrecorded?: boolean;
  title?: string;
}

/**
 * 블록 길이 → 돌이 길쭉한 정도. 20~80분을 10분 단위로 나눠 20분 = 1(동그라미), 10분마다 0.25씩 → 40분 1.5 · 60분 2 · 80분 2.5
 * 구현 가정: 10분 단위로 반올림하고 20분 미만은 20분, 80분 초과는 80분 모양
 */
export function stoneStretch(minutes?: number | null): number {
  if (!minutes || !Number.isFinite(minutes)) return 1;
  const step = Math.min(80, Math.max(20, Math.round(minutes / 10) * 10));
  return 1 + ((step - 20) / 10) * 0.25;
}

/** 돌 그림의 좌표계: 짧은 반지름 20을 기준으로, 길쭉한 만큼 그림 상자를 넓힘 */
function geom(minutes?: number | null, lie?: boolean, stretch?: number) {
  const k = stretch ?? stoneStretch(minutes);
  // 길어질수록 짧은 쪽을 조금 줄여서 덩어리가 커 보이지 않게 (20분 = 그대로, 최대 15%)
  const thin = Math.max(0.85, 1 - (k - 1) * 0.08);
  const rx = lie ? 20 * k * thin : 20 * (k > 1 ? thin : 1);
  const ry = lie ? 18.4 * (k > 1 ? thin : 1) : 18.4 * k * thin;
  const W = 64 + 2 * (rx - 20);
  const H = 64 + 2 * (ry - 18.4);
  return { rx, ry, W, H, cx: W / 2, cy: H / 2 + 2 };
}

/** 공부 블록 하나 = 돌 하나 */
/** 돌 그림의 화면 크기(px) — 타임라인에서 시각 글자를 돌 위·아래 끝에 맞출 때 */
export function stoneBox(size: number, opts: { minutes?: number | null; lie?: boolean; stretch?: number }) {
  const g = geom(opts.minutes, opts.lie, opts.stretch);
  const k = (size * 1.6) / 64;
  return { width: g.W * k, height: g.H * k, top: (g.cy - g.ry) * k, bottom: (g.cy + g.ry) * k };
}

export function Stone({ size = 28, title, ...art }: StoneProps) {
  const g = geom(art.minutes, art.lie, art.stretch);
  return (
    <svg className="stone" width={(size * 1.6 * g.W) / 64} height={(size * 1.6 * g.H) / 64} viewBox={`0 0 ${g.W} ${g.H}`} role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      <StoneArt {...art} />
    </svg>
  );
}

/**
 * 큰 그림(SVG) 안에 바로 놓는 돌. (x, y)가 돌 중심, r이 짧은 쪽 반지름.
 * 선 굵기도 같은 비율로 줄어들어 작은 화면 돌과 같은 그림체를 유지함
 */
export function StoneG({ x, y, r, className, style, ...art }: Omit<StoneProps, "size" | "title"> & { x: number; y: number; r: number; className?: string; style?: CSSProperties }) {
  const k = r / 20;
  const g = geom(art.minutes, art.lie, art.stretch);
  return (
    <g className={className} style={style}>
      <g transform={`translate(${x - g.cx * k} ${y - g.cy * k}) scale(${k})`}>
        <StoneArt {...art} />
      </g>
    </g>
  );
}

function StoneArt({ seed, fill, minutes, lie, stretch, color, focus, memo, hold, unrecorded }: Omit<StoneProps, "size" | "title">) {
  const uid = safeId(useId());
  const s = hashSeed(seed);
  const { rx, ry, cx, cy } = geom(minutes, lie, stretch);
  const r = Math.max(rx, ry);
  // 20분(동그라미)은 예전 조약돌 그대로, 길쭉한 돌만 자연스러운 긴 조약돌로
  const d = rx === 20 && ry === 18.4 ? pebblePath(cx, cy, rx, ry, s) : stonePath(cx, cy, rx, ry, s);
  const f = Math.max(0, Math.min(1, fill));
  const sw = focus ? 3 : 2.2;
  return (
    <>
      <defs>
        <Hatch id={`${uid}h`} gap={4.6} width={1.5} />
        <clipPath id={`${uid}c`}>
          <path d={d} />
        </clipPath>
      </defs>
      <path d={d} fill={color ?? NEUTRAL} />
      {f > 0 && !hold && (
        <g clipPath={`url(#${uid}c)`}>
          {/* 공부한 만큼 돌의 긴 방향(시간 방향)을 따라 빗금이 참: 세운 돌은 위에서부터, 눕힌 돌은 왼쪽부터 */}
          {f >= 1 ? (
            <path d={d} fill={`url(#${uid}h)`} />
          ) : lie ? (
            <rect x={cx - rx * 1.08} y={cy - r * 1.4} width={rx * 2.16 * f} height={r * 2.8} fill={`url(#${uid}h)`} />
          ) : (
            <rect x={cx - r * 1.4} y={cy - ry * 1.08} width={r * 2.8} height={ry * 2.16 * f} fill={`url(#${uid}h)`} />
          )}
          {f < 1 &&
            (lie ? (
              <path
                d={`M${cx - rx * 1.08 + rx * 2.16 * f},${cy - ry * 1.3} Q${cx - rx * 1.08 + rx * 2.16 * f - 2.2},${cy - ry * 0.45} ${cx - rx * 1.08 + rx * 2.16 * f},${cy} T${cx - rx * 1.08 + rx * 2.16 * f},${cy + ry * 1.3}`}
                fill="none"
                stroke={INK}
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            ) : (
              <path
                d={`M${cx - rx * 1.3},${cy - ry * 1.08 + ry * 2.16 * f} Q${cx - rx * 0.45},${cy - ry * 1.08 + ry * 2.16 * f - 2.2} ${cx},${cy - ry * 1.08 + ry * 2.16 * f} T${cx + rx * 1.3},${cy - ry * 1.08 + ry * 2.16 * f}`}
                fill="none"
                stroke={INK}
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            ))}
        </g>
      )}
      <path d={d} fill="none" stroke={INK} strokeWidth={sw} strokeLinejoin="round" strokeDasharray={hold ? "4 4" : undefined} />
      {hold && <Moss cx={cx} cy={cy} rx={rx} ry={ry} />}
      {focus &&
        [-60, -20, 20, 200, 240].map((a) => {
          const t = (a * Math.PI) / 180;
          return <line key={a} x1={cx + cos(t) * rx * 1.22} y1={cy + sin(t) * ry * 1.28} x2={cx + cos(t) * (rx * 1.22 + 8)} y2={cy + sin(t) * (ry * 1.28 + 8)} stroke={INK} strokeWidth={2} strokeLinecap="round" />;
        })}
      {memo && <Slip cx={cx} cy={cy} rx={rx} ry={ry} />}
      {unrecorded && <circle cx={cx + rx * 0.8} cy={cy - ry * 0.8} r={4.2} fill={STORM} stroke="#fff" strokeWidth={1.4} />}
    </>
  );
}

/** 꾸준히 쌓은 날 옆에 돋는 새싹 (x, y = 뿌리) */
export function Sprout({ x, y, k = 1 }: { x: number; y: number; k?: number }) {
  return (
    <g stroke={INK} strokeLinecap="round" strokeLinejoin="round">
      <path d={`M${x},${y} Q${x + 1},${y - 8 * k} ${x},${y - 13 * k}`} fill="none" strokeWidth={1.4} />
      <path d={`M${x},${y - 10 * k} C${x - 4 * k},${y - 16 * k} ${x - 11 * k},${y - 15 * k} ${x - 11 * k},${y - 11 * k} C${x - 8 * k},${y - 8 * k} ${x - 3 * k},${y - 8 * k} ${x},${y - 10 * k} Z`} fill={SPROUT} strokeWidth={1.2} />
      <path d={`M${x},${y - 12 * k} C${x + 4 * k},${y - 18 * k} ${x + 11 * k},${y - 17 * k} ${x + 11 * k},${y - 13 * k} C${x + 8 * k},${y - 10 * k} ${x + 3 * k},${y - 10 * k} ${x},${y - 12 * k} Z`} fill={SPROUT} strokeWidth={1.2} />
    </g>
  );
}

/** 보류한 돌 위의 이끼와 새싹 */
function Moss({ cx, cy, rx, ry }: { cx: number; cy: number; rx: number; ry: number }) {
  const n = 7;
  let d = "";
  for (let i = 0; i <= n; i++) {
    const a = ((-165 + (150 * i) / n) * Math.PI) / 180;
    const x = cx + cos(a) * rx * 0.98;
    const y = cy + sin(a) * ry * 0.98;
    if (i === 0) d += `M${x},${y}`;
    else {
      const am = ((-165 + (150 * (i - 0.5)) / n) * Math.PI) / 180;
      d += ` Q${cx + cos(am) * rx * 1.24},${cy + sin(am) * ry * 1.24} ${x},${y}`;
    }
  }
  const x = cx - 2;
  const y = cy - ry * 1.13;
  return (
    <g stroke={INK} strokeLinecap="round" strokeLinejoin="round">
      <path d={d} fill={MOSS} strokeWidth={1.4} />
      <path d={`M${x},${y} Q${x + 1},${y - 6} ${x},${y - 10}`} fill="none" strokeWidth={1.3} />
      <path d={`M${x},${y - 8} c-3,-5 -9,-4 -9,-1 c2,3 6,3 9,1 Z`} fill={SPROUT} strokeWidth={1.1} />
      <path d={`M${x},${y - 9} c3,-5 9,-4 9,-1 c-2,3 -6,3 -9,1 Z`} fill={SPROUT} strokeWidth={1.1} />
    </g>
  );
}

/** 이어할 메모 = 돌에 매단 쪽지 */
function Slip({ cx, cy, rx, ry }: { cx: number; cy: number; rx: number; ry: number }) {
  const ax = cx - rx * 0.5;
  const ay = cy - ry * 0.87;
  const px = ax - 12;
  const py = ay - 8;
  return (
    <g stroke={INK} strokeLinecap="round">
      <path d={`M${ax},${ay} Q${ax - 6},${ay - 8} ${px},${py}`} fill="none" strokeWidth={1.2} />
      <g transform={`rotate(-14 ${px} ${py})`}>
        <rect x={px - 11} y={py - 2} width={11} height={14} rx={1.2} fill="#fff" strokeWidth={1.3} />
        <line x1={px - 8.5} y1={py + 3} x2={px - 3} y2={py + 3} strokeWidth={0.9} />
        <line x1={px - 8.5} y1={py + 6.5} x2={px - 3} y2={py + 6.5} strokeWidth={0.9} />
      </g>
      <circle cx={ax} cy={ay} r={1.5} fill={INK} stroke="none" />
    </g>
  );
}

/**
 * 뽀모도로 돌 타이머. 실제 학습 60분 동안 빗금이 시계 방향으로 차고,
 * 60분을 넘긴 추가시간은 바깥 고리에 반대 방향으로 쌓임 (§4.4). 가운데 글자는 children.
 */
export function PomoStone({ seed, ratio, extraRatio, paused, color, children }: { seed: string; ratio: number; extraRatio: number; paused?: boolean; color?: string; children: ReactNode }) {
  const uid = safeId(useId());
  const s = hashSeed(seed);
  const c = 140;
  const R = 104;
  const d = pebblePath(c, c, R, R * 0.92, s);
  const inner = pebblePath(c, c, R * 0.66, R * 0.6, s + 3);
  const f = Math.max(0, Math.min(1, ratio));
  const rr = R + 18;
  const a1 = -Math.PI / 2 - extraRatio * 2 * Math.PI;
  return (
    <div className="pomo">
      <svg viewBox="0 0 280 280" aria-hidden>
        <defs>
          <Hatch id={`${uid}h`} gap={7} width={1.8} />
          <clipPath id={`${uid}c`}>
            <path d={d} />
          </clipPath>
        </defs>
        <path d={d} fill={color ?? NEUTRAL} />
        {f > 0 && (
          <g clipPath={`url(#${uid}c)`} opacity={paused ? 0.55 : 1}>
            {f >= 1 ? <path d={d} fill={`url(#${uid}h)`} /> : <path d={wedgePath(c, c, R * 1.6, f)} fill={`url(#${uid}h)`} />}
            {f < 1 && (
              <>
                <line x1={c} y1={c} x2={c} y2={c - R * 1.2} stroke={INK} strokeWidth={2} />
                <line x1={c} y1={c} x2={c + R * 1.2 * cos(-Math.PI / 2 + f * 2 * Math.PI)} y2={c + R * 1.2 * sin(-Math.PI / 2 + f * 2 * Math.PI)} stroke={INK} strokeWidth={2.4} />
              </>
            )}
          </g>
        )}
        <path d={inner} fill="#fff" stroke={INK} strokeWidth={1.4} />
        <path d={d} fill="none" stroke={INK} strokeWidth={2.6} strokeLinejoin="round" />
        {extraRatio > 0 && (
          <>
            <circle cx={c} cy={c} r={rr} fill="none" stroke={INK} strokeWidth={1.3} strokeDasharray="2 6" strokeLinecap="round" opacity={0.6} />
            <path d={`M${c},${c - rr} A${rr},${rr} 0 ${extraRatio > 0.5 ? 1 : 0} 0 ${c + rr * cos(a1)},${c + rr * sin(a1)}`} fill="none" stroke={STORM} strokeWidth={5} strokeLinecap="round" />
          </>
        )}
      </svg>
      <div className="pomo-center">{children}</div>
    </div>
  );
}
