// 돌탑 선화 디자인의 돌 그림 (docs/design/stone). 공부 블록 하나 = 돌 하나.
// 공부한 만큼 12시부터 시계 방향으로 빗금이 차고, 과목은 돌의 바탕색으로 구분합니다.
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
  /** 지름(px) */
  size?: number;
  /** 수행한 비율 0~1. 1이어도 '완료' 판정은 잔여율로 따로 함 */
  fill: number;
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

/** 공부 블록 하나 = 돌 하나 */
export function Stone({ size = 28, title, ...art }: StoneProps) {
  return (
    <svg className="stone" width={size * 1.6} height={size * 1.6} viewBox="0 0 64 64" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      <StoneArt {...art} />
    </svg>
  );
}

/**
 * 큰 그림(SVG) 안에 바로 놓는 돌. (x, y)가 돌 중심, r이 반지름.
 * 선 굵기도 같은 비율로 줄어들어 작은 화면 돌과 같은 그림체를 유지함
 */
export function StoneG({ x, y, r, className, style, ...art }: Omit<StoneProps, "size" | "title"> & { x: number; y: number; r: number; className?: string; style?: CSSProperties }) {
  const k = r / 20;
  return (
    <g className={className} style={style}>
      <g transform={`translate(${x - 32 * k} ${y - 34 * k}) scale(${k})`}>
        <StoneArt {...art} />
      </g>
    </g>
  );
}

function StoneArt({ seed, fill, color, focus, memo, hold, unrecorded }: Omit<StoneProps, "size" | "title">) {
  const uid = safeId(useId());
  const s = hashSeed(seed);
  const r = 20;
  const cx = 32;
  const cy = 34;
  const d = pebblePath(cx, cy, r, r * 0.92, s);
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
          {f >= 1 ? <path d={d} fill={`url(#${uid}h)`} /> : <path d={wedgePath(cx, cy, r * 1.8, f)} fill={`url(#${uid}h)`} />}
          {f < 1 && (
            <>
              <line x1={cx} y1={cy} x2={cx} y2={cy - r * 1.2} stroke={INK} strokeWidth={1.6} strokeLinecap="round" />
              <line x1={cx} y1={cy} x2={cx + r * 1.2 * cos(-Math.PI / 2 + f * 2 * Math.PI)} y2={cy + r * 1.2 * sin(-Math.PI / 2 + f * 2 * Math.PI)} stroke={INK} strokeWidth={1.6} strokeLinecap="round" />
            </>
          )}
        </g>
      )}
      <path d={d} fill="none" stroke={INK} strokeWidth={sw} strokeLinejoin="round" strokeDasharray={hold ? "4 4" : undefined} />
      {hold && <Moss cx={cx} cy={cy} r={r} />}
      {focus &&
        [-60, -20, 20, 200, 240].map((a) => {
          const t = (a * Math.PI) / 180;
          return <line key={a} x1={cx + cos(t) * r * 1.22} y1={cy + sin(t) * r * 1.22} x2={cx + cos(t) * r * 1.5} y2={cy + sin(t) * r * 1.5} stroke={INK} strokeWidth={2} strokeLinecap="round" />;
        })}
      {memo && <Slip cx={cx} cy={cy} r={r} />}
      {unrecorded && <circle cx={cx + r * 0.82} cy={cy - r * 0.82} r={4.2} fill={STORM} stroke="#fff" strokeWidth={1.4} />}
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
function Moss({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  const n = 7;
  let d = "";
  for (let i = 0; i <= n; i++) {
    const a = ((-165 + (150 * i) / n) * Math.PI) / 180;
    const x = cx + cos(a) * r * 0.98;
    const y = cy + sin(a) * r * 0.9;
    if (i === 0) d += `M${x},${y}`;
    else {
      const am = ((-165 + (150 * (i - 0.5)) / n) * Math.PI) / 180;
      d += ` Q${cx + cos(am) * r * 1.24},${cy + sin(am) * r * 1.14} ${x},${y}`;
    }
  }
  const x = cx - 2;
  const y = cy - r * 1.04;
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
function Slip({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  const ax = cx - r * 0.5;
  const ay = cy - r * 0.8;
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
