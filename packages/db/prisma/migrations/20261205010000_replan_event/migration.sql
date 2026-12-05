-- CreateTable
CREATE TABLE "replan_event" (
    "event_id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "trigger" TEXT NOT NULL,
    "summary" JSONB NOT NULL,

    CONSTRAINT "replan_event_pkey" PRIMARY KEY ("event_id")
);

-- CreateIndex
CREATE INDEX "replan_event_user_id_seq_idx" ON "replan_event"("user_id", "seq");

-- AddForeignKey
ALTER TABLE "replan_event" ADD CONSTRAINT "replan_event_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
