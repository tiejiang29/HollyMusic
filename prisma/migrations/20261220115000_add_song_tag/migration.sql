-- CreateTable
-- IF NOT EXISTS：离线批量打标脚本可能先按同一 DDL 建好表并写入数据，
-- 部署迁移时表已存在则跳过，不覆盖已有标签。
CREATE TABLE IF NOT EXISTS "SongTag" (
    "identity" TEXT NOT NULL PRIMARY KEY,
    "tagsJson" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'song',
    "confidence" REAL NOT NULL,
    "taxonomyVersion" INTEGER NOT NULL DEFAULT 1,
    "model" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ok',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "taggedAt" DATETIME NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SongTag_status_idx" ON "SongTag"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SongTag_taggedAt_idx" ON "SongTag"("taggedAt");
