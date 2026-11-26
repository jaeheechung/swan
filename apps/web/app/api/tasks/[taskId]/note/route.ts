// F07 메모만 수정: PATCH /api/tasks/:taskId/note {note: string | null} → { task }
// 수행률 기록·잔여율·배정·재계획은 바뀌지 않음 (§10.2 "메모만 수정"). 실행 중 세션이 있어도 수정 가능
// 구현 가정: note 필수, 2,000자 상한, 빈 값·공백만이면 null로 지움, 다른 키는 400 (ResumeNoteUpdate)
import { ResumeNoteUpdate } from "@swan/db";
import { handler, PathId, readJson } from "@/lib/server/http";
import { updateTaskNote } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 같은 본문을 반복해도 결과가 같으므로(멱등) request_id는 받지 않음
export const PATCH = handler(async (req, { params }: { params: Promise<{ taskId: string }> }) => {
  const taskId = PathId.parse((await params).taskId);
  const body = await readJson(req, ResumeNoteUpdate);
  const userId = await currentUserId();
  return Response.json(await updateTaskNote(getRepo(), userId, taskId, body));
});
