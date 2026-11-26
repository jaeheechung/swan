-- AlterTable
ALTER TABLE "external_source" ADD COLUMN     "exam_scope" TEXT,
ALTER COLUMN "raw_text" DROP NOT NULL;

-- CreateTable
CREATE TABLE "external_source_file" (
    "source_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,

    CONSTRAINT "external_source_file_pkey" PRIMARY KEY ("source_id","position")
);

-- AddForeignKey
ALTER TABLE "external_source_file" ADD CONSTRAINT "external_source_file_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "external_source"("source_id") ON DELETE CASCADE ON UPDATE CASCADE;
