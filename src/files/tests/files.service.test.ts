import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyReply } from "fastify";
import { FilesService } from "../files.service";
import type { FileDto } from "../dto/dto";

const LAUNCHER_DIR = "public/launcher";
const FIXTURE_NAME = "files-watcher-fixture.bin";
const FIXTURE_PATH = join(LAUNCHER_DIR, FIXTURE_NAME);

const files = new FilesService();

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor: условие не выполнено за отведённое время");
    }
    await Bun.sleep(50);
  }
}

beforeAll(async () => {
  writeFileSync(FIXTURE_PATH, "bootstrap-content");
  await files.onApplicationBootstrap();
  await Promise.race([
    new Promise<void>((resolve) => {
      files.watcherLauncher.once("ready", resolve);
    }),
    Bun.sleep(1000),
  ]);
});

afterAll(() => {
  rmSync(FIXTURE_PATH, { force: true });
  rmSync(join(LAUNCHER_DIR, `${FIXTURE_NAME}.filepart`), { force: true });
  files.onModuleDestroy();
});

interface CapturedReply {
  reply: FastifyReply;
  headers: Record<string, string>;
  streams: Readable[];
  raw: import("node:events").EventEmitter;
  statusCodes: number[];
}

function captureReply(requestHeaders: Record<string, string> = {}): CapturedReply {
  const headers: Record<string, string> = {};
  const streams: Readable[] = [];
  const statusCodes: number[] = [];
  const raw = new EventEmitter();
  const reply = {
    request: { headers: requestHeaders },
    header: (name: string, value: string) => {
      headers[name] = value;
      return reply;
    },
    code: (code: number) => {
      statusCodes.push(code);
      return reply;
    },
    send: (stream?: Readable) => {
      if (stream !== undefined) streams.push(stream);
    },
    raw,
  } as unknown as FastifyReply;
  return { reply, headers, streams, raw, statusCodes };
}

describe("FilesService — watcher и стриминг", () => {
  it("bootstrap индексирует файлы и создаёт папку лаунчера", async () => {
    const bootstrapName = "files-bootstrap-fixture.bin";
    const bootstrapPath = join(LAUNCHER_DIR, bootstrapName);
    writeFileSync(bootstrapPath, "bootstrap-content");
    const service = new FilesService();

    try {
      await service.onApplicationBootstrap();
      expect(existsSync(LAUNCHER_DIR)).toBeTrue();
      expect(service.launcherHash.has(bootstrapName)).toBeTrue();
    } finally {
      service.onModuleDestroy();
      rmSync(bootstrapPath, { force: true });
    }
  });

  it("getHash отсутствующего файла отвечает null", async () => {
    expect(await files.getHash("public/launcher/missing-file-for-hash.bin")).toBeNull();
  });

  it("watcher подхватывает добавление и изменение файла", async () => {
    writeFileSync(FIXTURE_PATH, "first-content");

    await waitFor(() => files.launcherHash.has(FIXTURE_NAME));
    const firstHash = files.launcherHash.get(FIXTURE_NAME);

    writeFileSync(FIXTURE_PATH, "second-content");
    await waitFor(() => files.launcherHash.get(FIXTURE_NAME) !== firstHash);

    expect(firstHash).toBeDefined();
  });

  it("watcher игнорирует .filepart", async () => {
    writeFileSync(join(LAUNCHER_DIR, `${FIXTURE_NAME}.filepart`), "partial");

    await Bun.sleep(700);

    expect(files.launcherHash.has(`${FIXTURE_NAME}.filepart`)).toBeFalse();
  });

  it("watcher удаляет запись при удалении файла", async () => {
    writeFileSync(FIXTURE_PATH, "to-delete");
    await waitFor(() => files.launcherHash.has(FIXTURE_NAME));
    await Bun.sleep(300);

    rmSync(FIXTURE_PATH);
    await waitFor(() => !files.launcherHash.has(FIXTURE_NAME));
  });

  it("ошибка watcher логируется и не роняет сервис", () => {
    expect(() => files.watcherLauncher.emit("error", new Error("watcher failed"))).not.toThrow();
  });

  it("sendFile отдаёт поток с заголовками и переживает ошибку потока", async () => {
    writeFileSync(FIXTURE_PATH, "stream-body");
    const { reply, headers, streams, raw } = captureReply();
    const fileInfo: FileDto = { url: FIXTURE_NAME };

    await files.sendFile(fileInfo, reply);

    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers["Content-Length"]).toBe(String("stream-body".length));
    const [stream] = streams;
    expect(stream).toBeDefined();
    expect(stream?.emit("error", new Error("stream failed"))).toBeTrue();
    raw.emit("close");
  });

  it("sendFile отдаёт 206 и Content-Range при Range-запросе", async () => {
    writeFileSync(FIXTURE_PATH, "stream-body");
    const { reply, headers, statusCodes, raw } = captureReply({ range: "bytes=0-3" });

    await files.sendFile({ url: FIXTURE_NAME } as FileDto, reply);

    expect(statusCodes).toEqual([206]);
    expect(headers["Content-Range"]).toBe(`bytes 0-3/${"stream-body".length}`);
    expect(headers["Content-Length"]).toBe("4");
    expect(headers["Accept-Ranges"]).toBe("bytes");
    raw.emit("close");
  });

  it("sendFile без Range отдаёт полный файл со статусом 200", async () => {
    const { reply, headers, statusCodes, streams, raw } = captureReply();

    await files.sendFile({ url: FIXTURE_NAME } as FileDto, reply);

    expect(statusCodes).toEqual([]);
    expect(headers["Content-Length"]).toBe(String("stream-body".length));
    expect(streams).toHaveLength(1);
    raw.emit("close");
  });

  it("sendFile отклоняет путь вне папки лаунчера", async () => {
    const { reply } = captureReply();

    await expect(
      files.sendFile({ url: "../textures/default.png" } as FileDto, reply),
    ).rejects.toThrow("Недопустимый путь к файлу");
  });

  it("первая сверка перехеширует существующую запись манифеста", async () => {
    const service = new FilesService();
    const staleName = "files-stale-hash-fixture.bin";
    const stalePath = join(LAUNCHER_DIR, staleName);
    writeFileSync(stalePath, "actual-content");
    service.launcherHash.set(staleName, "stale-hash");

    let hashCalls = 0;
    const getHashOriginal = service.getHash;
    service.getHash = async (url: string): Promise<string | null> => {
      if (url === stalePath) hashCalls += 1;
      return getHashOriginal.call(service, url);
    };

    try {
      triggerIndexRescan(service);
      await Bun.sleep(400);

      expect(hashCalls).toBe(1);
      expect(service.launcherHash.get(staleName)).not.toBe("stale-hash");
    } finally {
      service.getHash = getHashOriginal;
      rmSync(stalePath, { force: true });
    }
  });

  it("повторная сверка не перехеширует неизменённую запись", async () => {
    const service = new FilesService();
    const stableName = "files-stable-hash-fixture.bin";
    const stablePath = join(LAUNCHER_DIR, stableName);
    writeFileSync(stablePath, "stable-content");
    service.launcherHash.set(stableName, "stale-hash");

    let hashCalls = 0;
    const getHashOriginal = service.getHash;
    service.getHash = async (url: string): Promise<string | null> => {
      if (url === stablePath) hashCalls += 1;
      return getHashOriginal.call(service, url);
    };

    try {
      triggerIndexRescan(service);
      await Bun.sleep(400);
      expect(hashCalls).toBe(1);

      triggerIndexRescan(service);
      await Bun.sleep(400);
      expect(hashCalls).toBe(1);
    } finally {
      service.getHash = getHashOriginal;
      rmSync(stablePath, { force: true });
    }
  });

  it("событие watcher не публикует хеш файла, изменяющегося во время хеширования", async () => {
    const service = new FilesService();
    const growingName = "files-watcher-growing-fixture.bin";
    const growingPath = join(LAUNCHER_DIR, growingName);
    writeFileSync(growingPath, "first-half");

    const getHashOriginal = service.getHash;
    service.getHash = async (url: string): Promise<string | null> => {
      if (url !== growingPath) return getHashOriginal.call(service, url);
      writeFileSync(growingPath, "first-half-second-half");
      return "partial-hash";
    };

    try {
      await (
        service as unknown as {
          handleWatcherFileEvent(
            dir: string,
            map: Map<string, string>,
            filePath: string,
            event: string,
          ): Promise<void>;
        }
      ).handleWatcherFileEvent(LAUNCHER_DIR, service.launcherHash, growingPath, "change");

      expect(service.launcherHash.has(growingName)).toBeFalse();
    } finally {
      service.getHash = getHashOriginal;
      rmSync(growingPath, { force: true });
    }
  });

  it("хеш, завершившийся после удаления файла, не возвращает запись в карту", async () => {
    writeFileSync(FIXTURE_PATH, "race-content");
    await waitFor(() => files.launcherHash.has(FIXTURE_NAME));

    const getHashOriginal = files.getHash;
    files.getHash = async (): Promise<string | null> => "stale-hash";
    try {
      rmSync(FIXTURE_PATH, { force: true });
      files.launcherHash.delete(FIXTURE_NAME);

      await (
        files as unknown as {
          handleWatcherFileEvent(
            dir: string,
            map: Map<string, string>,
            filePath: string,
            event: string,
          ): Promise<void>;
        }
      ).handleWatcherFileEvent(LAUNCHER_DIR, files.launcherHash, FIXTURE_PATH, "change");

      expect(files.launcherHash.has(FIXTURE_NAME)).toBeFalse();
      expect(files.getList().files[FIXTURE_NAME]).toBeUndefined();
    } finally {
      files.getHash = getHashOriginal;
      rmSync(FIXTURE_PATH, { force: true });
    }
  });

  it("сверка с диском удаляет фантом из манифеста при потерянном unlink", () => {
    const phantomName = "files-phantom-fixture.bin";
    files.launcherHash.set(phantomName, "phantom-hash");

    triggerIndexRescan(files);

    expect(files.launcherHash.has(phantomName)).toBeFalse();
    expect(files.getList().files[phantomName]).toBeUndefined();
  });

  it("сверка с диском подхватывает файл, добавленный мимо watcher (потерянный add)", async () => {
    const lostName = "files-lost-add-fixture.bin";
    const lostPath = join(LAUNCHER_DIR, lostName);
    writeFileSync(lostPath, "lost-add-content");

    triggerIndexRescan(files);
    await waitFor(() => files.launcherHash.has(lostName));

    expect(files.launcherHash.get(lostName)).toBeDefined();

    rmSync(lostPath, { force: true });
    triggerIndexRescan(files);
    expect(files.launcherHash.has(lostName)).toBeFalse();
  });

  it("сверка с диском пропускает файл, изменяющийся во время хеширования", async () => {
    const service = new FilesService();
    const growingName = "files-growing-fixture.bin";
    const growingPath = join(LAUNCHER_DIR, growingName);
    writeFileSync(growingPath, "first-half");

    let resolveHashStarted!: () => void;
    const hashStarted = new Promise<void>((resolve) => {
      resolveHashStarted = resolve;
    });
    const getHashOriginal = service.getHash;
    service.getHash = async (url: string): Promise<string | null> => {
      if (url !== growingPath) return getHashOriginal.call(service, url);
      resolveHashStarted();
      writeFileSync(growingPath, "first-half-second-half");
      return "partial-hash";
    };

    try {
      triggerIndexRescan(service);
      await hashStarted;
      await Bun.sleep(50);

      expect(service.launcherHash.has(growingName)).toBeFalse();
    } finally {
      service.getHash = getHashOriginal;
    }

    try {
      triggerIndexRescan(service);
      await waitFor(() => service.launcherHash.has(growingName));

      expect(service.launcherHash.get(growingName)).not.toBe("partial-hash");
    } finally {
      rmSync(growingPath, { force: true });
    }

    triggerIndexRescan(service);
    expect(service.launcherHash.has(growingName)).toBeFalse();
  });
});

describe("FilesService — папки синхронизации и докачки", () => {
  it("getFolderList отдаёт только файлы из указанных папок без захвата соседних по префиксу", () => {
    const seeded: Record<string, string> = {
      "sync-fixture/one.jar": "hash-1",
      "sync-fixture/nested/two.jar": "hash-2",
      "sync-fixture-extra/sibling.jar": "hash-3",
      "sync-other/three.jar": "hash-4",
    };
    try {
      for (const [key, hash] of Object.entries(seeded)) files.launcherHash.set(key, hash);

      const page = files.getFolderList(["sync-fixture", "sync-other"]);

      expect(Object.keys(page.files)).toEqual([
        "sync-fixture/nested/two.jar",
        "sync-fixture/one.jar",
        "sync-other/three.jar",
      ]);
      expect(page.total).toBe(3);
    } finally {
      for (const key of Object.keys(seeded)) files.launcherHash.delete(key);
    }
  });

  it("getFolderList без папок отдаёт пустой список", () => {
    const page = files.getFolderList([]);

    expect(page.files).toEqual({});
    expect(page.total).toBe(0);
  });

  it("getFolderList пагинирует по offset/limit", () => {
    const seeded = ["sync-page/a.jar", "sync-page/b.jar", "sync-page/c.jar"];
    try {
      seeded.forEach((key, index) => files.launcherHash.set(key, `sync-page-hash-${index}`));

      const page = files.getFolderList(["sync-page"], 1, 1);

      expect(Object.keys(page.files)).toEqual(["sync-page/b.jar"]);
      expect(page.total).toBe(3);
    } finally {
      seeded.forEach((key) => files.launcherHash.delete(key));
    }
  });

  it("getList исключает переданные папки синхронизации", () => {
    const key = "sync-list-excluded/file.jar";
    try {
      files.launcherHash.set(key, "sync-list-hash");

      expect(files.getList(undefined, undefined, []).files[key]).toBe("sync-list-hash");
      expect(
        files.getList(undefined, undefined, ["sync-list-excluded"]).files[key],
      ).toBeUndefined();
    } finally {
      files.launcherHash.delete(key);
    }
  });

  it("getFolders отдаёт видимые каталоги лаунчера по алфавиту без optional-mods", () => {
    const prefix = `folders-fixture-${process.pid}`;
    const first = join(LAUNCHER_DIR, `${prefix}-a`);
    const second = join(LAUNCHER_DIR, `${prefix}-b`);
    const hidden = join(LAUNCHER_DIR, `.${prefix}-hidden`);

    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    mkdirSync(hidden, { recursive: true });

    try {
      const folders = files.getFolders();

      expect(folders).toContain(`${prefix}-a`);
      expect(folders).toContain(`${prefix}-b`);
      expect(folders).not.toContain(`.${prefix}-hidden`);
      expect(folders).not.toContain("optional-mods");
      expect(folders.indexOf(`${prefix}-a`)).toBeLessThan(folders.indexOf(`${prefix}-b`));
      expect(folders.every((name) => !name.includes("/"))).toBeTrue();
    } finally {
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
      rmSync(hidden, { recursive: true, force: true });
    }
  });

  it("getFolders не включает файлы лаунчера", () => {
    const fixtureName = `folders-file-fixture-${process.pid}.bin`;
    const fixturePath = join(LAUNCHER_DIR, fixtureName);
    writeFileSync(fixturePath, "file-content");

    try {
      expect(files.getFolders()).not.toContain(fixtureName);
    } finally {
      rmSync(fixturePath, { force: true });
    }
  });
});

function triggerIndexRescan(service: FilesService): void {
  (service as unknown as { reconcileLauncherIndex(): void }).reconcileLauncherIndex();
}
