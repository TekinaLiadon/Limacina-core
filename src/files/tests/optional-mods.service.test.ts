import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ICacheStore } from "../../cache/cache_store";
import {
  FILES_LIST_EXCLUDED_FOLDERS,
  FilesService,
  MODS_FOLDER,
  OPTIONAL_MODS_FOLDER,
} from "../files.service";
import {
  MODS_CACHE_KEY,
  MODS_LIST_CACHE_TTL_MS,
  MODS_LOCK_KEY,
  ModsService,
  OPTIONAL_MODS_CACHE_KEY,
  OPTIONAL_MODS_LOCK_KEY,
} from "../mods.service";

class TestCacheStore implements ICacheStore {
  readonly values = new Map<string, unknown>();
  readonly ttls = new Map<string, number | undefined>();
  readonly deleted: string[] = [];

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.values.set(key, value);
    this.ttls.set(key, ttlMs);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
    this.deleted.push(key);
  }
}

const ROOT_DIR = join("tmp", "optional-mods-service-test");
const MODS_DIR = join(ROOT_DIR, MODS_FOLDER);
const OPTIONAL_DIR = join(ROOT_DIR, OPTIONAL_MODS_FOLDER);
const TMP_DIR = join(ROOT_DIR, "upload");

let cache: TestCacheStore;
let modsService: ModsService;
let optionalModsService: ModsService;

function writeMod(dir: string, name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

function writeTemp(name: string, content: string): string {
  const tempPath = join(TMP_DIR, name);
  writeFileSync(tempPath, content);
  return tempPath;
}

beforeEach((): void => {
  rmSync(ROOT_DIR, { recursive: true, force: true });
  mkdirSync(MODS_DIR, { recursive: true });
  mkdirSync(OPTIONAL_DIR, { recursive: true });
  mkdirSync(TMP_DIR, { recursive: true });
  cache = new TestCacheStore();
  modsService = new ModsService(cache, MODS_DIR, TMP_DIR);
  optionalModsService = new ModsService(cache, OPTIONAL_DIR, TMP_DIR, {
    cacheKey: OPTIONAL_MODS_CACHE_KEY,
    lockKey: OPTIONAL_MODS_LOCK_KEY,
  });
});

afterEach((): void => {
  rmSync(ROOT_DIR, { recursive: true, force: true });
});

describe("Папка необязательных модов в FilesService", (): void => {
  it("исключает optional-mods из основного списка и отдаёт отдельную карту", (): void => {
    expect(FILES_LIST_EXCLUDED_FOLDERS).toContain(OPTIONAL_MODS_FOLDER);
    expect(OPTIONAL_MODS_FOLDER).not.toBe(MODS_FOLDER);

    const filesService = new FilesService();
    filesService.launcherHash.set("optional-mods/probe.jar", "hash-optional");
    filesService.launcherHash.set("mods/probe.jar", "hash-mods");
    filesService.launcherHash.set("files/client.jar", "hash-plain");

    try {
      const list = filesService.getList();
      expect(Object.keys(list.files)).toContain("files/client.jar");
      expect(list.files["optional-mods/probe.jar"]).toBeUndefined();
      expect(list.files["mods/probe.jar"]).toBeUndefined();

      const optional = filesService.getExtraList(OPTIONAL_MODS_FOLDER);
      expect(optional.files).toEqual({ "optional-mods/probe.jar": "hash-optional" });
    } finally {
      filesService.launcherHash.clear();
    }
  });
});

describe("ModsService необязательных модов", (): void => {
  it("использует свой ключ кеша и отдельный ключ лок-файла", async (): Promise<void> => {
    expect(OPTIONAL_MODS_LOCK_KEY).not.toBe(MODS_LOCK_KEY);

    writeMod(OPTIONAL_DIR, "a.jar", "123");
    await optionalModsService.getMods();

    expect(cache.values.has(OPTIONAL_MODS_CACHE_KEY)).toBeTrue();
    expect(cache.values.has(MODS_CACHE_KEY)).toBeFalse();
    expect(cache.ttls.get(OPTIONAL_MODS_CACHE_KEY)).toBe(MODS_LIST_CACHE_TTL_MS);
  });

  it("допускает одинаковые имена модов в двух папках", async (): Promise<void> => {
    writeMod(MODS_DIR, "shared.jar", "regular-content");
    writeMod(OPTIONAL_DIR, "shared.jar", "optional-content");

    expect(await modsService.getMods()).toEqual([{ name: "shared.jar", size: 15 }]);
    expect(await optionalModsService.getMods()).toEqual([{ name: "shared.jar", size: 16 }]);

    const tempPath = writeTemp("shared.part", "replaced-in-optional");
    await optionalModsService.uploadMods([{ name: "shared.jar", tempPath }]);

    expect(readFileSync(join(OPTIONAL_DIR, "shared.jar"), "utf-8")).toBe("replaced-in-optional");
    expect(readFileSync(join(MODS_DIR, "shared.jar"), "utf-8")).toBe("regular-content");
    await optionalModsService.deleteMod("shared.jar");
    expect(existsSync(join(MODS_DIR, "shared.jar"))).toBeTrue();
  });

  it("загружает моды с атомарным откатом и сбрасывает только свой кеш", async (): Promise<void> => {
    writeMod(OPTIONAL_DIR, "existing.jar", "old-content");
    await optionalModsService.getMods();

    const validTemp = writeTemp("existing.part", "new-content");
    const missingTemp = join(TMP_DIR, "missing.part");

    await expect(
      optionalModsService.uploadMods([
        { name: "existing.jar", tempPath: validTemp },
        { name: "broken.jar", tempPath: missingTemp },
      ]),
    ).rejects.toBeDefined();

    expect(readFileSync(join(OPTIONAL_DIR, "existing.jar"), "utf-8")).toBe("old-content");
    expect(existsSync(join(OPTIONAL_DIR, "broken.jar"))).toBeFalse();
    expect(cache.deleted).not.toContain(OPTIONAL_MODS_CACHE_KEY);

    const freshTemp = writeTemp("fresh.part", "fresh");
    const result = await optionalModsService.uploadMods([
      { name: "fresh.jar", tempPath: freshTemp },
    ]);

    expect(result).toEqual({ uploaded: ["fresh.jar"] });
    expect(existsSync(freshTemp)).toBeFalse();
    expect(cache.deleted).toContain(OPTIONAL_MODS_CACHE_KEY);
    expect(cache.deleted).not.toContain(MODS_CACHE_KEY);
  });

  it("валидирует имена: traversal, dot-имя и отсутствие мода", async (): Promise<void> => {
    writeFileSync(join(ROOT_DIR, "secret.jar"), "secret");
    mkdirSync(join(OPTIONAL_DIR, "folder.jar"));

    await expect(optionalModsService.deleteMod("../secret.jar")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(optionalModsService.deleteMod(".hidden.jar")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(optionalModsService.deleteMod("missing.jar")).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(optionalModsService.deleteMod("folder.jar")).rejects.toBeInstanceOf(
      NotFoundException,
    );

    expect(existsSync(join(ROOT_DIR, "secret.jar"))).toBeTrue();
    expect(existsSync(join(OPTIONAL_DIR, "folder.jar"))).toBeTrue();
  });
});
