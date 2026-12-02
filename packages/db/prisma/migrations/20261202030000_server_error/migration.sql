-- CreateTable
CREATE TABLE "server_error" (
    "ref" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" TEXT,

    CONSTRAINT "server_error_pkey" PRIMARY KEY ("ref")
);

-- CreateIndex
CREATE INDEX "server_error_at_idx" ON "server_error"("at");

