import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import {
  PANEL_DEPLOY_LOCK_STALE_MS,
  assertValidPanelRef,
  acquirePanelDeployLock,
  releasePanelDeployLock,
  resolveDefaultBranch,
  resolveDeployRevision,
  restorePanelBackup,
  runPanelStep,
  swapPanelDirectory,
  TechnicalPanelDeployService,
} from "../technical-panel-deploy.service";
import {
  DEFAULT_PANEL_PUBLIC_DIR,
  DEFAULT_PANEL_REPO_DIR,
  PANEL_DEPLOY_LOCK_TOKEN_FILENAME,
  PANEL_DIR_NAME,
  PROJECT_ROOT,
  buildPanelBackupName,
  buildPanelDeployLockPath,
  isPanelBackupEntry,
} from "../panel-deploy-dirs";

const PANEL_RUNTIME_PROBE = `#!/usr/bin/env node
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";

const phase = process.argv[2];
const runtime = process.versions.bun ? "bun" : "node";
appendFileSync(".panel-runtimes", \`\${phase}: \${runtime}\\n\`);

if (phase === "build") {
  mkdirSync(".output/public", { recursive: true });
  copyFileSync("page.html", ".output/public/index.html");
}
`;

const FIXTURE_PACKAGE = JSON.stringify({
  name: "limacina-panel-fixture",
  private: true,
  scripts: {
    postinstall: "./panel-runtime-probe.js postinstall",
    build: "./panel-runtime-probe.js build",
  },
});

const GIT_AUTHOR = ["-c", "user.name=fixture", "-c", "user.email=fixture@limacina.local"];

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

function canTestPermissions(): boolean {
  return process.platform !== "win32" && process.getuid !== undefined && process.getuid() !== 0;
}

describe("TechnicalPanelDeployService — деплой админ-панели", (): void => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "limacina-panel-fixture-"));
  const panelFixture = join(fixtureRoot, "panel-repo");
  const collisionFixture = join(fixtureRoot, "collision-repo");
  const failingFixture = join(fixtureRoot, "failing-repo");
  const noOutputFixture = join(fixtureRoot, "no-output-repo");
  const workdirs: string[] = [];
  const logger = new Logger("TechnicalPanelDeployService");

  function makeWorkDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "limacina-panel-work-"));
    workdirs.push(dir);
    return dir;
  }

  function createService(
    fixture: string,
    dirs?: { repoDir: string; publicDir: string },
  ): { service: TechnicalPanelDeployService; repoDir: string; publicDir: string } {
    const repoDir = dirs?.repoDir ?? makeWorkDir();
    const publicDir = dirs?.publicDir ?? makeWorkDir();
    const service = new TechnicalPanelDeployService({
      repoUrl: fixture,
      repoDir,
      publicDir,
    });
    return { service, repoDir, publicDir };
  }

  function panelContent(publicDir: string): string {
    return readFileSync(join(publicDir, PANEL_DIR_NAME, "index.html"), "utf-8").trim();
  }

  function backupEntries(publicDir: string): string[] {
    if (!existsSync(publicDir)) return [];
    return readdirSync(publicDir).filter(isPanelBackupEntry);
  }

  beforeAll((): void => {
    git(["init", "-b", "main", panelFixture], fixtureRoot);
    writeFileSync(join(panelFixture, "package.json"), FIXTURE_PACKAGE);
    writeFileSync(join(panelFixture, "panel-runtime-probe.js"), PANEL_RUNTIME_PROBE);
    chmodSync(join(panelFixture, "panel-runtime-probe.js"), 0o755);
    writeFileSync(join(panelFixture, "page.html"), "panel-v1");
    git(["add", "-A"], panelFixture);
    git([...GIT_AUTHOR, "commit", "-m", "v1"], panelFixture);
    git(["tag", "v1.0.0"], panelFixture);
    writeFileSync(join(panelFixture, "page.html"), "panel-v2");
    git(["add", "-A"], panelFixture);
    git([...GIT_AUTHOR, "commit", "-m", "v2"], panelFixture);

    git(["init", "-b", "main", collisionFixture], fixtureRoot);
    writeFileSync(join(collisionFixture, "package.json"), FIXTURE_PACKAGE);
    writeFileSync(join(collisionFixture, "panel-runtime-probe.js"), PANEL_RUNTIME_PROBE);
    chmodSync(join(collisionFixture, "panel-runtime-probe.js"), 0o755);
    writeFileSync(join(collisionFixture, "page.html"), "collision-v1");
    writeFileSync(join(collisionFixture, "v2"), "decoy-v2");
    writeFileSync(join(collisionFixture, "9.9"), "decoy-9.9");
    git(["add", "-A"], collisionFixture);
    git([...GIT_AUTHOR, "commit", "-m", "collision v1"], collisionFixture);
    git(["tag", "v2"], collisionFixture);
    writeFileSync(join(collisionFixture, "page.html"), "collision-v2");
    git(["add", "-A"], collisionFixture);
    git([...GIT_AUTHOR, "commit", "-m", "collision v2"], collisionFixture);

    git(["init", "-b", "main", failingFixture], fixtureRoot);
    writeFileSync(
      join(failingFixture, "package.json"),
      JSON.stringify({
        name: "limacina-panel-failing",
        private: true,
        scripts: { build: "exit 1" },
      }),
    );
    git(["add", "-A"], failingFixture);
    git([...GIT_AUTHOR, "commit", "-m", "failing build"], failingFixture);

    git(["init", "-b", "main", noOutputFixture], fixtureRoot);
    writeFileSync(
      join(noOutputFixture, "package.json"),
      JSON.stringify({
        name: "limacina-panel-no-output",
        private: true,
        scripts: { build: "mkdir -p .output/public" },
      }),
    );
    git(["add", "-A"], noOutputFixture);
    git([...GIT_AUTHOR, "commit", "-m", "no output"], noOutputFixture);
  });

  afterAll((): void => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    for (const dir of workdirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("разворачивает сборку панели в public/panel: clone → install → build → swap", async (): Promise<void> => {
    const { service, repoDir, publicDir } = createService(panelFixture);

    const result = await service.deploy();

    expect(result.ref).toBe("main");
    expect(result.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(result.panelDir).toBe(join(publicDir, PANEL_DIR_NAME));
    expect(panelContent(publicDir)).toBe("panel-v2");
    const runtimes = readFileSync(join(repoDir, ".panel-runtimes"), "utf-8");
    expect(runtimes).toContain("postinstall: bun");
    expect(runtimes).toContain("build: bun");
  }, 30_000);

  it("повторный деплой переиспользует чекаут и обновляет панель", async (): Promise<void> => {
    const { service, publicDir } = createService(panelFixture);
    await service.deploy();

    const result = await service.deploy();

    expect(result.ref).toBe("main");
    expect(panelContent(publicDir)).toBe("panel-v2");
  }, 30_000);

  it("деплой по тегу откатывает версию, повторный деплой по умолчанию возвращается на ветку", async (): Promise<void> => {
    const { service, publicDir } = createService(panelFixture);

    const tagged = await service.deploy("v1.0.0");
    expect(tagged.ref).toBe("v1.0.0");
    expect(panelContent(publicDir)).toBe("panel-v1");

    const latest = await service.deploy();
    expect(latest.ref).toBe("main");
    expect(panelContent(publicDir)).toBe("panel-v2");
  }, 30_000);

  it("деплой по ref, имя которого совпадает с отслеживаемым файлом, ставит HEAD на ref, а не на путь из индекса", async (): Promise<void> => {
    const { service, publicDir } = createService(collisionFixture);

    const result = await service.deploy("v2");

    const tagCommit = execFileSync("git", ["rev-parse", "v2^{commit}"], {
      cwd: collisionFixture,
      encoding: "utf-8",
    }).trim();
    expect(result.ref).toBe("v2");
    expect(result.revision).toBe(tagCommit);
    expect(panelContent(publicDir)).toBe("collision-v1");
  }, 30_000);

  it("деплой по несуществующему ref, совпадающему с именем отслеживаемого файла, отклоняется вместо ложного успеха", async (): Promise<void> => {
    const { publicDir } = createService(collisionFixture);
    await new TechnicalPanelDeployService({
      repoUrl: collisionFixture,
      repoDir: makeWorkDir(),
      publicDir,
    }).deploy();
    const { service } = createService(collisionFixture, {
      repoDir: makeWorkDir(),
      publicDir,
    });

    await expect(service.deploy("9.9")).rejects.toThrow("не является коммитом");

    expect(panelContent(publicDir)).toBe("collision-v2");
  }, 30_000);

  it("первый деплой создаёт каталог панели без резервных копий", async (): Promise<void> => {
    const { service, publicDir } = createService(panelFixture);
    expect(existsSync(join(publicDir, PANEL_DIR_NAME))).toBe(false);

    await service.deploy();

    expect(panelContent(publicDir)).toBe("panel-v2");
    expect(backupEntries(publicDir)).toHaveLength(0);
  }, 30_000);

  it("неудачная сборка сохраняет предыдущую панель", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    await new TechnicalPanelDeployService({
      repoUrl: panelFixture,
      repoDir: makeWorkDir(),
      publicDir,
    }).deploy();
    const { service } = createService(failingFixture, {
      repoDir: makeWorkDir(),
      publicDir,
    });

    await expect(service.deploy()).rejects.toThrow("bun run build");

    expect(panelContent(publicDir)).toBe("panel-v2");
    expect(backupEntries(publicDir)).toHaveLength(0);
  }, 30_000);

  it("сборка без index.html прерывает деплой до подмены каталога", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    await new TechnicalPanelDeployService({
      repoUrl: panelFixture,
      repoDir: makeWorkDir(),
      publicDir,
    }).deploy();
    const { service } = createService(noOutputFixture, {
      repoDir: makeWorkDir(),
      publicDir,
    });

    await expect(service.deploy()).rejects.toThrow("index.html");

    expect(panelContent(publicDir)).toBe("panel-v2");
    expect(backupEntries(publicDir)).toHaveLength(0);
  }, 30_000);

  it("неудачный clone не трогает существующую панель", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    await new TechnicalPanelDeployService({
      repoUrl: panelFixture,
      repoDir: makeWorkDir(),
      publicDir,
    }).deploy();
    const { service } = createService(join(fixtureRoot, "absent-repo"), {
      repoDir: makeWorkDir(),
      publicDir,
    });

    await expect(service.deploy()).rejects.toThrow("git clone");

    expect(panelContent(publicDir)).toBe("panel-v2");
  }, 30_000);

  it("отклоняет ref с ведущим дефисом до любых git-команд", async (): Promise<void> => {
    const { service, repoDir, publicDir } = createService(panelFixture);

    await expect(service.deploy("--orphan")).rejects.toThrow("Недопустимый ref");
    await expect(service.deploy("-b evil")).rejects.toThrow("Недопустимый ref");

    expect(existsSync(join(repoDir, ".git"))).toBe(false);
    expect(existsSync(join(publicDir, PANEL_DIR_NAME))).toBe(false);
  }, 30_000);

  it("отклоняет ref вне допустимого паттерна", (): void => {
    for (const ref of ["bad ref", "main;rm", "ref|pipe", "", "main\norphan"]) {
      expect(() => assertValidPanelRef(ref)).toThrow("Недопустимый ref");
    }
    expect(() => assertValidPanelRef("v1.0.0")).not.toThrow();
    expect(() => assertValidPanelRef("feature/panel_2")).not.toThrow();
    expect(() => assertValidPanelRef("9c49fcba1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d")).not.toThrow();
  });

  it("существующий не-git каталог с файлами не удаляется, деплой отклоняется", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    const occupiedRepoDir = makeWorkDir();
    writeFileSync(join(occupiedRepoDir, "leftover.lock"), "important data");
    const { service } = createService(panelFixture, {
      repoDir: occupiedRepoDir,
      publicDir,
    });

    await expect(service.deploy()).rejects.toThrow("не является git-репозиторием");

    expect(readFileSync(join(occupiedRepoDir, "leftover.lock"), "utf-8")).toBe("important data");
    expect(existsSync(join(occupiedRepoDir, ".git"))).toBe(false);
    expect(existsSync(join(publicDir, PANEL_DIR_NAME))).toBe(false);
  }, 30_000);

  it("частичный .git после SIGKILL clone не считается валидным чекаутом — деплой пересоздаёт его", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    const brokenRepoDir = makeWorkDir();
    git(["init", "-b", "main", brokenRepoDir], fixtureRoot);
    rmSync(join(brokenRepoDir, ".git", "HEAD"), { force: true });
    const { service } = createService(panelFixture, {
      repoDir: brokenRepoDir,
      publicDir,
    });

    const result = await service.deploy();

    expect(result.ref).toBe("main");
    expect(panelContent(publicDir)).toBe("panel-v2");
    expect(existsSync(join(brokenRepoDir, ".git", "HEAD"))).toBe(true);
  }, 30_000);

  it("deploy() восстанавливает панель из crash-окна подмены", async (): Promise<void> => {
    const { service, publicDir } = createService(panelFixture);
    const backupPath = join(publicDir, buildPanelBackupName("crash-window"));
    mkdirSync(backupPath, { recursive: true });
    writeFileSync(join(backupPath, "index.html"), "panel-crashed");

    const result = await service.deploy();

    expect(result.ref).toBe("main");
    expect(panelContent(publicDir)).toBe("panel-v2");
    expect(backupEntries(publicDir)).toHaveLength(0);
  }, 30_000);

  it("дефолтные каталоги якорятся к корню проекта независимо от cwd", (): void => {
    expect(DEFAULT_PANEL_REPO_DIR).toBe(join(PROJECT_ROOT, "tmp", "panel-admin"));
    expect(DEFAULT_PANEL_PUBLIC_DIR).toBe(join(PROJECT_ROOT, "public"));

    const previousCwd = process.cwd();
    process.chdir(mkdtempSync(join(tmpdir(), "limacina-panel-cwd-")));
    try {
      const service = new TechnicalPanelDeployService();
      expect(service["repoDir"]).toBe(DEFAULT_PANEL_REPO_DIR);
      expect(service["publicDir"]).toBe(DEFAULT_PANEL_PUBLIC_DIR);
    } finally {
      process.chdir(previousCwd);
    }
  });

  describe("swapPanelDirectory", (): void => {
    it("подменяет каталог панели содержимым сборки", (): void => {
      const publicDir = makeWorkDir();
      mkdirSync(join(publicDir, PANEL_DIR_NAME), { recursive: true });
      writeFileSync(join(publicDir, PANEL_DIR_NAME, "index.html"), "panel-old");
      const holder = makeWorkDir();
      const buildOutputDir = join(holder, "public");
      mkdirSync(buildOutputDir, { recursive: true });
      writeFileSync(join(buildOutputDir, "index.html"), "panel-new");

      swapPanelDirectory(logger, publicDir, buildOutputDir);

      expect(panelContent(publicDir)).toBe("panel-new");
      expect(backupEntries(publicDir)).toHaveLength(0);
      expect(existsSync(buildOutputDir)).toBe(false);
    });

    it("откатывает панель из резервной копии при сбое подмены", (): void => {
      if (!canTestPermissions()) return;
      const publicDir = makeWorkDir();
      mkdirSync(join(publicDir, PANEL_DIR_NAME), { recursive: true });
      writeFileSync(join(publicDir, PANEL_DIR_NAME, "index.html"), "panel-old");
      const holder = makeWorkDir();
      const buildOutputDir = join(holder, "public");
      mkdirSync(buildOutputDir, { recursive: true });
      writeFileSync(join(buildOutputDir, "index.html"), "panel-new");
      chmodSync(holder, 0o555);

      try {
        expect(() => swapPanelDirectory(logger, publicDir, buildOutputDir)).toThrow();
        expect(panelContent(publicDir)).toBe("panel-old");
        expect(backupEntries(publicDir)).toHaveLength(0);
      } finally {
        chmodSync(holder, 0o755);
      }
    });

    it("не трогает панель при сбое создания резервной копии", (): void => {
      if (!canTestPermissions()) return;
      const publicDir = makeWorkDir();
      mkdirSync(join(publicDir, PANEL_DIR_NAME), { recursive: true });
      writeFileSync(join(publicDir, PANEL_DIR_NAME, "index.html"), "panel-old");
      const holder = makeWorkDir();
      const buildOutputDir = join(holder, "public");
      mkdirSync(buildOutputDir, { recursive: true });
      writeFileSync(join(buildOutputDir, "index.html"), "panel-new");
      chmodSync(publicDir, 0o555);

      try {
        expect(() => swapPanelDirectory(logger, publicDir, buildOutputDir)).toThrow();
        expect(panelContent(publicDir)).toBe("panel-old");
        expect(backupEntries(publicDir)).toHaveLength(0);
      } finally {
        chmodSync(publicDir, 0o755);
      }
    });

    it("переносит сборку на другую файловую систему через копирование (EXDEV)", (): void => {
      const shmRoot = "/dev/shm";
      if (!existsSync(shmRoot) || statSync(shmRoot).dev === statSync(tmpdir()).dev) return;
      const publicDir = makeWorkDir();
      mkdirSync(join(publicDir, PANEL_DIR_NAME), { recursive: true });
      writeFileSync(join(publicDir, PANEL_DIR_NAME, "index.html"), "panel-old");
      const buildOutputDir = mkdtempSync(join(shmRoot, "limacina-panel-exdev-"));
      writeFileSync(join(buildOutputDir, "index.html"), "panel-new");

      swapPanelDirectory(logger, publicDir, buildOutputDir);

      expect(panelContent(publicDir)).toBe("panel-new");
      expect(backupEntries(publicDir)).toHaveLength(0);
      expect(existsSync(buildOutputDir)).toBe(false);
    });
  });

  describe("restorePanelBackup", (): void => {
    function makePanelDir(publicDir: string, content: string, partialAssets: boolean): string {
      const panelDir = join(publicDir, PANEL_DIR_NAME);
      mkdirSync(join(panelDir, "assets"), { recursive: true });
      writeFileSync(join(panelDir, "index.html"), content);
      if (partialAssets) {
        writeFileSync(join(panelDir, "assets", "broken.js"), "half-copied");
      }
      return panelDir;
    }

    function makeRestoreBackup(publicDir: string, content: string): string {
      const backupPath = join(publicDir, buildPanelBackupName("restore-check"));
      mkdirSync(backupPath, { recursive: true });
      writeFileSync(join(backupPath, "index.html"), content);
      return backupPath;
    }

    it("затирает частичный каталог панели перед восстановлением из бэкапа", (): void => {
      const publicDir = makeWorkDir();
      const panelDir = makePanelDir(publicDir, "half-copied", true);
      const backupPath = makeRestoreBackup(publicDir, "panel-old");

      restorePanelBackup(logger, backupPath, panelDir);

      expect(panelContent(publicDir)).toBe("panel-old");
      expect(existsSync(join(panelDir, "assets", "broken.js"))).toBe(false);
      expect(existsSync(backupPath)).toBe(false);
    });

    it("оставляет каталог панели нетронутым, если бэкап уже потреблён", (): void => {
      const publicDir = makeWorkDir();
      const panelDir = makePanelDir(publicDir, "panel-restored", false);
      const missingBackup = join(publicDir, buildPanelBackupName("consumed"));

      restorePanelBackup(logger, missingBackup, panelDir);

      expect(panelContent(publicDir)).toBe("panel-restored");
    });

    it("восстанавливает бэкап при отсутствующем каталоге панели", (): void => {
      const publicDir = makeWorkDir();
      const panelDir = join(publicDir, PANEL_DIR_NAME);
      const backupPath = makeRestoreBackup(publicDir, "panel-old");

      restorePanelBackup(logger, backupPath, panelDir);

      expect(panelContent(publicDir)).toBe("panel-old");
      expect(existsSync(backupPath)).toBe(false);
    });
  });

  describe("resolveDeployRevision", (): void => {
    it("возвращает ревизию чекаута", async (): Promise<void> => {
      const repo = join(fixtureRoot, "revision-repo");
      git(["init", "-b", "main", repo], fixtureRoot);
      writeFileSync(join(repo, "file.txt"), "r");
      git(["add", "-A"], repo);
      git([...GIT_AUTHOR, "commit", "-m", "r"], repo);

      const revision = await resolveDeployRevision(logger, repo);
      const expected = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf-8",
      }).trim();

      expect(revision).toBe(expected);
    });

    it("сбой определения ревизии даёт unknown и не роняет вызов", async (): Promise<void> => {
      const repoDir = makeWorkDir();

      await expect(
        resolveDeployRevision(logger, repoDir, async () => {
          throw new Error("превышен таймаут определения ревизии");
        }),
      ).resolves.toBe("unknown");
    });
  });

  describe("runPanelStep", (): void => {
    it("выполняет успешный шаг", async (): Promise<void> => {
      await runPanelStep(logger, "version", ["bun", "--version"], 30_000, process.cwd());
    });

    it("бросает ошибку шага при ненулевом коде выхода", async (): Promise<void> => {
      await expect(
        runPanelStep(logger, "bun-fail", ["bun", "-e", "process.exit(3)"], 30_000, process.cwd()),
      ).rejects.toThrow("bun-fail");
    });

    it("бросает ошибку таймаута на зависшем шаге", async (): Promise<void> => {
      await expect(
        runPanelStep(
          logger,
          "bun-hang",
          ["bun", "-e", "await Bun.sleep(30_000)"],
          300,
          process.cwd(),
        ),
      ).rejects.toThrow(/таймаут/);
    }, 10_000);

    it("бросает ошибку при отсутствии команды", async (): Promise<void> => {
      await expect(
        runPanelStep(logger, "missing", ["limacina-missing-cmd-xyz"], 5_000, process.cwd()),
      ).rejects.toThrow("не запущена");
    });
  });

  it("деплой отклоняет чекаут с чужим origin до fetch и checkout", async (): Promise<void> => {
    const { publicDir } = createService(panelFixture);
    await new TechnicalPanelDeployService({
      repoUrl: panelFixture,
      repoDir: makeWorkDir(),
      publicDir,
    }).deploy();
    const foreignRepoDir = makeWorkDir();
    git(["clone", panelFixture, foreignRepoDir], fixtureRoot);
    const { service } = createService("https://example.invalid/limacina-panel.git", {
      repoDir: foreignRepoDir,
      publicDir,
    });

    await expect(service.deploy()).rejects.toThrow("чужой репозиторий");

    expect(existsSync(join(foreignRepoDir, ".git"))).toBe(true);
    expect(panelContent(publicDir)).toBe("panel-v2");
  }, 30_000);

  describe("лок деплоя панели", (): void => {
    it("второй параллельный deploy отклоняется локом и не трогает repoDir и панель", async (): Promise<void> => {
      const repoDir = makeWorkDir();
      const publicDir = makeWorkDir();
      const token = await acquirePanelDeployLock(repoDir, 100, logger);
      try {
        const service = new TechnicalPanelDeployService({
          repoUrl: panelFixture,
          repoDir,
          publicDir,
          lockTimeoutMs: 250,
        });

        await expect(service.deploy()).rejects.toThrow("уже выполняется");

        expect(existsSync(join(repoDir, ".git"))).toBe(false);
        expect(existsSync(join(publicDir, PANEL_DIR_NAME))).toBe(false);
      } finally {
        releasePanelDeployLock(repoDir, token, logger);
      }

      const retry = new TechnicalPanelDeployService({
        repoUrl: panelFixture,
        repoDir,
        publicDir,
        lockTimeoutMs: 250,
      });
      expect((await retry.deploy()).ref).toBe("main");
      expect(panelContent(publicDir)).toBe("panel-v2");
    }, 30_000);

    it("лок снимается после аварийного завершения деплоя", async (): Promise<void> => {
      const repoDir = makeWorkDir();
      const publicDir = makeWorkDir();
      const service = new TechnicalPanelDeployService({
        repoUrl: failingFixture,
        repoDir,
        publicDir,
        lockTimeoutMs: 250,
      });

      await expect(service.deploy()).rejects.toThrow("bun run build");

      expect(existsSync(buildPanelDeployLockPath(repoDir))).toBe(false);

      const retry = new TechnicalPanelDeployService({
        repoUrl: failingFixture,
        repoDir,
        publicDir,
        lockTimeoutMs: 250,
      });
      await expect(retry.deploy()).rejects.toThrow("bun run build");
      expect(existsSync(buildPanelDeployLockPath(repoDir))).toBe(false);
    }, 30_000);

    it("сбой mkdir лока, отличная от занятого лока, пробрасывается сразу", async (): Promise<void> => {
      if (!canTestPermissions()) return;
      const parent = makeWorkDir();
      const repoDir = join(parent, "repo");

      chmodSync(parent, 0o555);
      let caught: unknown;
      try {
        caught = await acquirePanelDeployLock(repoDir, 1_000, logger).then(
          (): string => "acquired",
          (error: unknown): unknown => error,
        );
      } finally {
        chmodSync(parent, 0o755);
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as NodeJS.ErrnoException).code).toBe("EACCES");
      expect((caught as Error).message).not.toContain("уже выполняется");
    });

    it("сбой записи токена подчищает каталог лока и пробрасывает ошибку", async (): Promise<void> => {
      if (!canTestPermissions()) return;
      const repoDir = makeWorkDir();
      const lockPath = buildPanelDeployLockPath(repoDir);
      const previousUmask = process.umask(0o222);
      try {
        await expect(acquirePanelDeployLock(repoDir, 100, logger)).rejects.toThrow();
      } finally {
        process.umask(previousUmask);
      }

      expect(existsSync(lockPath)).toBe(false);

      const token = await acquirePanelDeployLock(repoDir, 100, logger);
      expect(readFileSync(join(lockPath, PANEL_DEPLOY_LOCK_TOKEN_FILENAME), "utf-8")).toBe(token);
      releasePanelDeployLock(repoDir, token, logger);
      expect(existsSync(lockPath)).toBe(false);
    });

    it("протухший лок перехватывается, деплой выполняется", async (): Promise<void> => {
      const repoDir = makeWorkDir();
      const publicDir = makeWorkDir();
      await acquirePanelDeployLock(repoDir, 100, logger);
      const lockPath = buildPanelDeployLockPath(repoDir);
      const past = new Date(Date.now() - PANEL_DEPLOY_LOCK_STALE_MS - 60_000);
      utimesSync(lockPath, past, past);

      const service = new TechnicalPanelDeployService({
        repoUrl: panelFixture,
        repoDir,
        publicDir,
        lockTimeoutMs: 2_000,
      });
      const result = await service.deploy();

      expect(result.ref).toBe("main");
      expect(panelContent(publicDir)).toBe("panel-v2");
      expect(existsSync(lockPath)).toBe(false);
    }, 30_000);
  });

  describe("resolveDefaultBranch", (): void => {
    it("возвращает ветку по умолчанию из origin/HEAD", async (): Promise<void> => {
      const cloneDir = makeWorkDir();
      git(["clone", panelFixture, join(cloneDir, "checkout")], cloneDir);

      expect(await resolveDefaultBranch(logger, join(cloneDir, "checkout"))).toBe("main");
    });

    it("возвращает main вне git-репозитория", async (): Promise<void> => {
      expect(await resolveDefaultBranch(logger, makeWorkDir())).toBe("main");
    });

    it("возвращает main без origin/HEAD", async (): Promise<void> => {
      const bareDir = makeWorkDir();
      git(["init", "-b", "main", join(bareDir, "repo")], bareDir);

      expect(await resolveDefaultBranch(logger, join(bareDir, "repo"))).toBe("main");
    });
  });
});

describe("panel-deploy-dirs — имена резервных копий", (): void => {
  it("формирует и распознаёт dot-имя резервной копии", (): void => {
    const name = buildPanelBackupName("abc-123");
    expect(name.startsWith(".panel.old-")).toBe(true);
    expect(isPanelBackupEntry(name)).toBe(true);
    expect(isPanelBackupEntry("panel")).toBe(false);
    expect(isPanelBackupEntry(".staging-abc")).toBe(false);
    expect(isPanelBackupEntry(".panel.oldx")).toBe(false);
    expect(isPanelBackupEntry(".panel")).toBe(false);
  });
});
