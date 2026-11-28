-- CreateTable
CREATE TABLE "agent_call" (
    "call_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "duration_ms" INTEGER,
    "ok" BOOLEAN,
    "error_code" TEXT,
    "counted" BOOLEAN NOT NULL DEFAULT true,
    "model" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "total_tokens" INTEGER,

    CONSTRAINT "agent_call_pkey" PRIMARY KEY ("call_id")
);

-- CreateIndex
CREATE INDEX "agent_call_user_id_started_at_idx" ON "agent_call"("user_id", "started_at");

-- AddForeignKey
ALTER TABLE "agent_call" ADD CONSTRAINT "agent_call_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
