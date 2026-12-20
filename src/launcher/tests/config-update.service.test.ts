import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stringify as stringifyToml } from "smol-toml";
import { ConfigUpdateService } from "../config-update.service";

const CONFIG_FILE = "config.toml";
const CONFIG_BACKUP = "config.toml.bak";

const validDto = {
  projectName: "AtomicProject",
  mcVersion: "1.21.1",
  modLoader: "neoforge",
  loaderVersion: "21.1.0",
  jvmArgs: ["-XX:+UseG1GC"],
  minMemory: "-Xms512M",
  maxMemory: "-Xmx2048M",
  online: true,
};

describe("ConfigUpdateService — атомарная запись config.toml", (): void => {
  let configExisted = false;

  beforeAll(() => {
    configExisted = existsSync(CONFIG_FILE);
    if (configExisted) renameSync(CONFIG_FILE, CONFIG_BACKUP);
  });

  afterAll(() => {
    if (existsSync(CONFIG_FILE)) rmSync(CONFIG_FILE, { force: true });
    if (existsSync(`${CONFIG_FILE}.tmp`)) rmSync(`${CONFIG_FILE}.tmp`, { force: true });
    if (configExisted && existsSync(CONFIG_BACKUP)) renameSync(CONFIG_BACKUP, CONFIG_FILE);
  });

  it("пишет конфиг через temp+rename: tmp-файла после записи нет", (): void => {
    const service = new ConfigUpdateService();

    const result = service.update(validDto);

    expect(result.projectName).toBe("AtomicProject");
    expect(readFileSync(CONFIG_FILE, "utf-8")).toContain("AtomicProject");
    expect(existsSync(`${CONFIG_FILE}.tmp`)).toBe(false);
  });

  it("по умолчанию пишет mods в syncFolders и пустой additiveFolders, если конфига нет и PATCH поле не передал", (): void => {
    const service = new ConfigUpdateService();
    rmSync(CONFIG_FILE, { force: true });

    const result = service.update(validDto);

    expect(result.syncFolders).toEqual(["mods"]);
    expect(result.additiveFolders).toEqual([]);
    const written = readFileSync(CONFIG_FILE, "utf-8");
    expect(written).toContain('"mods"');
    expect(written).toContain("additiveFolders = []");
  });

  it("подставляет mods, если в существующем config.toml поля syncFolders нет", (): void => {
    const service = new ConfigUpdateService();
    writeFileSync(CONFIG_FILE, `${stringifyToml(validDto)}\n`);

    const result = service.update(validDto);

    expect(result.syncFolders).toEqual(["mods"]);
  });

  it("сохраняет явный пустой syncFolders", (): void => {
    const service = new ConfigUpdateService();

    const result = service.update({ ...validDto, syncFolders: [] });

    expect(result.syncFolders).toEqual([]);
    expect(readFileSync(CONFIG_FILE, "utf-8")).toContain("syncFolders = []");
  });

  it("нормализует переданный syncFolders", (): void => {
    const service = new ConfigUpdateService();

    const result = service.update({ ...validDto, syncFolders: [" mods/ ", "config\\sub", "mods"] });

    expect(result.syncFolders).toEqual(["mods", "config/sub"]);
  });

  it("пишет syncFolders в config.toml", (): void => {
    const service = new ConfigUpdateService();

    service.update({ ...validDto, syncFolders: ["mods", "config"] });

    const written = readFileSync(CONFIG_FILE, "utf-8");
    expect(written).toContain("syncFolders = [");
    expect(written).toContain('"config"');
  });

  it("сохраняет прежний syncFolders, если PATCH его не передал", (): void => {
    const service = new ConfigUpdateService();
    writeFileSync(CONFIG_FILE, `${stringifyToml({ ...validDto, syncFolders: ["config"] })}\n`);

    const result = service.update(validDto);

    expect(result.syncFolders).toEqual(["config"]);
    expect(readFileSync(CONFIG_FILE, "utf-8")).toContain('"config"');
  });

  it("нормализует additiveFolders и исключает из них папки из syncFolders", (): void => {
    const service = new ConfigUpdateService();

    const result = service.update({
      ...validDto,
      syncFolders: ["mods"],
      additiveFolders: [" config/ ", "mods", "config\\sub", "config"],
    });

    expect(result.additiveFolders).toEqual(["config", "config/sub"]);
    const written = readFileSync(CONFIG_FILE, "utf-8");
    expect(written).toContain("additiveFolders = [");
    expect(written).toContain('"config/sub"');
  });

  it("сохраняет прежний additiveFolders, если PATCH его не передал", (): void => {
    const service = new ConfigUpdateService();
    writeFileSync(
      CONFIG_FILE,
      `${stringifyToml({ ...validDto, syncFolders: ["mods"], additiveFolders: ["config"] })}\n`,
    );

    const result = service.update(validDto);

    expect(result.additiveFolders).toEqual(["config"]);
    expect(readFileSync(CONFIG_FILE, "utf-8")).toContain('"config"');
  });

  it("при сбое переименования старый конфиг остаётся нетронутым, tmp подчищается", (): void => {
    const service = new ConfigUpdateService();
    writeFileSync(CONFIG_FILE, 'projectName = "OldProject"\n');

    const renameSpy = spyOn(nodeFs, "renameSync").mockImplementation(() => {
      throw new Error("rename failed");
    });

    expect(() => service.update(validDto)).toThrow("rename failed");
    renameSpy.mockRestore();

    expect(readFileSync(CONFIG_FILE, "utf-8")).toContain("OldProject");
    expect(existsSync(`${CONFIG_FILE}.tmp`)).toBe(false);
  });
});
