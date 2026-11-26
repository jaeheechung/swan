-- 결정 #172: 사용자 추가 요청(F09 새 과업 추가) 기능 제거 (#173). 재계획은 그대로 유지.
-- DropForeignKey
ALTER TABLE "extra_request" DROP CONSTRAINT "extra_request_owner_id_fkey";

-- DropTable
DROP TABLE "extra_request";

-- DropEnum
DROP TYPE "ExtraRequestStatus";
