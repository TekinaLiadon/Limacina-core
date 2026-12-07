import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Logger } from "@nestjs/common";
import { listDirEntriesQuietly } from "../utils/fs";

export const MODS_BACKUP_DIR_PREFIX = ".mods-backup-";
export const MODS_BACKUP_SUFFIX = ".backup";
export const MODS_BACKUP_FRESH_MS = 30 * 60_000;

export interface ModsBackupSweepOptions {
  freshWindowMs?: number;
}

export function buildModsBackupDirName(modsDirName: string): string {
  return `${MODS_BACKUP_DIR_PREFIX}${modsDirName}`;
}

export function buildModsBackupRoot(uploadTmpDir: string, modsDir: string): string {
  return join(dirname(uploadTmpDir), buildModsBackupDirName(basename(modsDir)));
}

export function buildModBackupName(modName: string): string {
  return `${modName}${MODS_BACKUP_SUFFIX}`;
}

export function parseModBackupEntry(entry: string): string | undefined {
  if (!entry.endsWith(MODS_BACKUP_SUFFIX)) return undefined;
  const modName = entry.slice(0, -MODS_BACKUP_SUFFIX.length);
  if (!modName || modName === "." || modName === ".." || modName.includes("/")) return undefined;
  return modName;
}

export function recoverModsBackups(
  modsDir: string,
  backupRoot: string,
  logger: Logger,
  options: ModsBackupSweepOptions = {},
): void {
  for (const entry of listDirEntriesQuietly(backupRoot)) {
    const modName = parseModBackupEntry(entry);
    if (!modName) continue;
    const targetPath = join(modsDir, modName);
    if (existsSync(targetPath)) continue;

    const backupPath = join(backupRoot, entry);
    if (isEntryFresh(backupPath, options.freshWindowMs)) {
      logger.warn(
        { backup: entry },
        "Восстановление мода отложено: бэкап создан недавно — возможно, выполняется загрузка",
      );
      continue;
    }

    try {
      mkdirSync(modsDir, { recursive: true });
      renameSync(backupPath, targetPath);
      logger.warn(
        { backup: entry, restored: targetPath },
        "Мод восстановлен из резервной копии после прерванной замены",
      );
    } catch (error) {
      logger.error(
        { err: error, backup: backupPath },
        "Не удалось восстановить мод из резервной копии",
      );
    }
  }
}

export function cleanupModsBackups(
  modsDir: string,
  backupRoot: string,
  logger: Logger,
  options: ModsBackupSweepOptions = {},
): void {
  for (const entry of listDirEntriesQuietly(backupRoot)) {
    const modName = parseModBackupEntry(entry);
    if (!modName) continue;
    if (!existsSync(join(modsDir, modName))) continue;

    const backupPath = join(backupRoot, entry);
    if (isEntryFresh(backupPath, options.freshWindowMs)) continue;

    try {
      rmSync(backupPath, { force: true });
    } catch (error) {
      logger.error({ err: error, backup: backupPath }, "Не удалось удалить резервную копию мода");
    }
  }
}

function isEntryFresh(fullPath: string, freshWindowMs: number | undefined): boolean {
  if (freshWindowMs === undefined) return false;
  try {
    return Date.now() - statSync(fullPath).mtimeMs < freshWindowMs;
  } catch {
    return false;
  }
}
