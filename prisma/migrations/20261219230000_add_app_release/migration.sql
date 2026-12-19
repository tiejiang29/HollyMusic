-- CreateTable
CREATE TABLE "AppRelease" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "packageName" TEXT NOT NULL,
    "versionCode" INTEGER NOT NULL,
    "versionName" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "changelog" TEXT NOT NULL DEFAULT '',
    "force" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "AppRelease_packageName_versionCode_key" ON "AppRelease"("packageName", "versionCode");

-- CreateIndex
CREATE INDEX "AppRelease_packageName_versionCode_idx" ON "AppRelease"("packageName", "versionCode");
