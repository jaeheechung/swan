-- Prisma 스키마로 표현할 수 없는 부분 유일 인덱스 (수동 작성, #73 #84)
-- 구현 가정: 이전 경합(#73)으로 같은 Task에 진행 중(RUNNING·PAUSED) 세션이 여럿 남아 있으면, 가장 늦게 시작한 것만
--           남기고 나머지는 종료로 정리한다. 행·이벤트는 지우지 않고(§10.2 기록 보존) END 이벤트를 덧붙여 상태와
--           이벤트 기록이 어긋나지 않게 한다. 종료 시각 = 그 세션의 마지막 이벤트 시각(시간 역행 방지),
--           실제 학습시간은 0으로 둔다(같은 시간대의 남은 세션과 중복 합산 방지, §9-3).
WITH dup AS (
  SELECT s."session_id",
         GREATEST(
           s."started_at",
           COALESCE((SELECT max(e."at") FROM "timer_event" e WHERE e."session_id" = s."session_id"), s."started_at")
         ) AS end_at
  FROM "execution_session" s
  WHERE s."status" <> 'ENDED' AND EXISTS (
    SELECT 1 FROM "execution_session" o
    WHERE o."task_id" = s."task_id" AND o."status" <> 'ENDED'
      AND (o."started_at", o."session_id") > (s."started_at", s."session_id"))
), ev AS (
  INSERT INTO "timer_event" ("event_id", "session_id", "type", "at")
  SELECT 'evt_mig84_' || d."session_id", d."session_id", 'END'::"TimerEventType", d.end_at FROM dup d
)
UPDATE "execution_session" s
SET "status" = 'ENDED'::"SessionStatus", "ended_at" = d.end_at, "active_seconds" = 0
FROM dup d WHERE s."session_id" = d."session_id";

-- Task당 ENDED가 아닌(RUNNING·PAUSED) 세션은 하나
CREATE UNIQUE INDEX "execution_session_one_active" ON "execution_session"("task_id") WHERE "status" <> 'ENDED';
