import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import {
  MODS_BACKUP_FRESH_MS,
  buildModBackupName,
  buildModsBackupDirName,
  buildModsBackupRoot,
  cleanupModsBackups,
  parseModBackupEntry,
  recoverModsBackups,
} from "../mods-backup-dirs";

const logger = new Logger("mods-backup-dirs");
const workdirs: string[] = [];

function makeWorkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "limacina-mods-backup-"));
  workdirs.push(dir);
  return dir;
}

afterAll((): void => {
  for (const dir of workdirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("mods-backup-dirs — имена бэкапов модов", (): void => {
  it("формирует и разбирает имя бэкапа с суффиксом", (): void => {
    const entry = buildModBackupName("replace.jar");
    expect(entry).toBe("replace.jar.backup");
    expect(parseModBackupEntry(entry)).toBe("replace.jar");
    expect(parseModBackupEntry("half.part")).toBeUndefined();
    expect(parseModBackupEntry(".backup")).toBeUndefined();
    expect(parseModBackupEntry("..backup")).toBeUndefined();
    expect(parseModBackupEntry("nested/dir.backup")).toBeUndefined();
  });

  it("имя каталога бэкапов — dot-имя с суффиксом каталога модов", (): void => {
    expect(buildModsBackupDirName("mods")).toBe(".mods-backup-mods");
    expect(buildModsBackupDirName("optional-mods")).toBe(".mods-backup-optional-mods");
    expect(buildModsBackupRoot(join("tmp", "upload-tmp"), join("public", "launcher", "mods"))).toBe(
      join("tmp", ".mods-backup-mods"),
    );
  });
});

describe("mods-backup-dirs — восстановление бэкапов модов", (): void => {
  function makeCrashState(
    root: string,
    modName: string,
    content: string,
  ): { modsDir: string; backupRoot: string } {
    const modsDir = join(root, "mods");
    const backupRoot = buildModsBackupRoot(join(root, "upload-tmp"), modsDir);
    mkdirSync(backupRoot, { recursive: true });
    writeFileSync(join(backupRoot, buildModBackupName(modName)), content);
    return { modsDir, backupRoot };
  }

  it("восстанавливает мод при отсутствующем целевом файле (crash между rename)", (): void => {
    const root = makeWorkDir();
    const { modsDir, backupRoot } = makeCrashState(root, "lost.jar", "old-mod");

    recoverModsBackups(modsDir, backupRoot, logger);

    expect(readFileSync(join(modsDir, "lost.jar"), "utf-8")).toBe("old-mod");
  });

  it("не трогает бэкап при существующем целевом файле — замена уже завершилась", (): void => {
    const root = makeWorkDir();
    const { modsDir, backupRoot } = makeCrashState(root, "kept.jar", "old-mod");
    mkdirSync(modsDir, { recursive: true });
    writeFileSync(join(modsDir, "kept.jar"), "new-mod");

    recoverModsBackups(modsDir, backupRoot, logger);

    expect(readFileSync(join(modsDir, "kept.jar"), "utf-8")).toBe("new-mod");
  });

  it("при окне свежести откладывает восстановление, выполняет его после устаревания", (): void => {
    const root = makeWorkDir();
    const { modsDir, backupRoot } = makeCrashState(root, "fresh.jar", "old-mod");

    recoverModsBackups(modsDir, backupRoot, logger, { freshWindowMs: MODS_BACKUP_FRESH_MS });

    expect(existsSync(join(modsDir, "fresh.jar"))).toBe(false);

    const backupPath = join(backupRoot, buildModBackupName("fresh.jar"));
    const past = new Date(Date.now() - MODS_BACKUP_FRESH_MS - 60_000);
    utimesSync(backupPath, past, past);
    recoverModsBackups(modsDir, backupRoot, logger, { freshWindowMs: MODS_BACKUP_FRESH_MS });

    expect(readFileSync(join(modsDir, "fresh.jar"), "utf-8")).toBe("old-mod");
  });

  it("переживает отсутствие каталога бэкапов", (): void => {
    const root = makeWorkDir();

    expect(() =>
      recoverModsBackups(join(root, "mods"), join(root, "absent-backups"), logger),
    ).not.toThrow();
  });
});

describe("mods-backup-dirs — чистка бэкапов модов", (): void => {
  function makeBackup(
    root: string,
    modName: string,
    content: string,
  ): {
    modsDir: string;
    backupRoot: string;
    backupPath: string;
  } {
    const modsDir = join(root, "mods");
    const backupRoot = buildModsBackupRoot(join(root, "upload-tmp"), modsDir);
    mkdirSync(backupRoot, { recursive: true });
    const backupPath = join(backupRoot, buildModBackupName(modName));
    writeFileSync(backupPath, content);
    return { modsDir, backupRoot, backupPath };
  }

  it("удаляет бэкап, когда целевой мод на месте", (): void => {
    const root = makeWorkDir();
    const { modsDir, backupRoot, backupPath } = makeBackup(root, "done.jar", "old-mod");
    mkdirSync(modsDir, { recursive: true });
    writeFileSync(join(modsDir, "done.jar"), "new-mod");

    cleanupModsBackups(modsDir, backupRoot, logger);

    expect(readFileSync(join(modsDir, "done.jar"), "utf-8")).toBe("new-mod");
    expect(existsSync(backupPath)).toBe(false);
  });

  it("оставляет бэкап при отсутствующем целевом моде — единственная копия", (): void => {
    const root = makeWorkDir();
    const { modsDir, backupRoot, backupPath } = makeBackup(root, "sole.jar", "old-mod");
    mkdirSync(modsDir, { recursive: true });

    cleanupModsBackups(modsDir, backupRoot, logger);

    expect(readFileSync(backupPath, "utf-8")).toBe("old-mod");
  });

  it("при окне свежести оставляет свежий бэкап и удаляет протухший", (): void => {
    const root = makeWorkDir();
    const fresh = makeBackup(root, "fresh.jar", "fresh-mod");
    const stale = makeBackup(root, "stale.jar", "stale-mod");
    mkdirSync(fresh.modsDir, { recursive: true });
    writeFileSync(join(fresh.modsDir, "fresh.jar"), "live-mod");
    writeFileSync(join(stale.modsDir, "stale.jar"), "live-mod");
    const past = new Date(Date.now() - MODS_BACKUP_FRESH_MS - 60_000);
    utimesSync(stale.backupPath, past, past);

    cleanupModsBackups(fresh.modsDir, fresh.backupRoot, logger, {
      freshWindowMs: MODS_BACKUP_FRESH_MS,
    });
    cleanupModsBackups(stale.modsDir, stale.backupRoot, logger, {
      freshWindowMs: MODS_BACKUP_FRESH_MS,
    });

    expect(readFileSync(fresh.backupPath, "utf-8")).toBe("fresh-mod");
    expect(readFileSync(join(stale.modsDir, "stale.jar"), "utf-8")).toBe("live-mod");
  });

  it("переживает отсутствие каталога бэкапов", (): void => {
    const root = makeWorkDir();

    expect(() =>
      cleanupModsBackups(join(root, "mods"), join(root, "absent-backups"), logger),
    ).not.toThrow();
  });
});
