import { describe, expect, it } from "bun:test";
import { normalizeSyncFolders, parseLauncherConfig, resolveSyncFolders } from "../launcher.service";

describe("parseLauncherConfig — форма config.toml", (): void => {
  const validToml = `projectName = "Cordelia"
mcVersion = "1.21.1"
modLoader = "neoforge"
loaderVersion = "21.1.234"
jvmArgs = ["-Xms512M", "-Xmx2560M"]
minMemory = "-Xms512M"
maxMemory = "-Xmx2560M"
online = true`;

  it("парсит валидный конфиг в LauncherConfigDto", (): void => {
    const config = parseLauncherConfig(validToml);

    expect(config).toEqual({
      projectName: "Cordelia",
      mcVersion: "1.21.1",
      modLoader: "neoforge",
      loaderVersion: "21.1.234",
      jvmArgs: ["-Xms512M", "-Xmx2560M"],
      minMemory: "-Xms512M",
      maxMemory: "-Xmx2560M",
      online: true,
    });
  });

  it("отбрасывает посторонние ключи, не нарушая форму DTO", (): void => {
    const config = parseLauncherConfig(`${validToml}\nextraneous = "junk"`);

    expect(config).toBeDefined();
    expect("extraneous" in config!).toBe(false);
  });

  it("отклоняет поле неверного типа (online строкой)", (): void => {
    expect(
      parseLauncherConfig(validToml.replace("online = true", 'online = "yes"')),
    ).toBeUndefined();
  });

  it("отклоняет jvmArgs не-массивом", (): void => {
    expect(
      parseLauncherConfig(
        validToml.replace('jvmArgs = ["-Xms512M", "-Xmx2560M"]', 'jvmArgs = "-Xms512M"'),
      ),
    ).toBeUndefined();
  });

  it("отклоняет jvmArgs с не-строковым элементом", (): void => {
    expect(
      parseLauncherConfig(
        validToml.replace('jvmArgs = ["-Xms512M", "-Xmx2560M"]', "jvmArgs = [512]"),
      ),
    ).toBeUndefined();
  });

  it("отклоняет конфиг без обязательного поля", (): void => {
    expect(parseLauncherConfig(validToml.replace('minMemory = "-Xms512M"\n', ""))).toBeUndefined();
  });

  it("парсит необязательный syncFolders", (): void => {
    const config = parseLauncherConfig(`${validToml}\nsyncFolders = ["mods", "config"]`);

    expect(config?.syncFolders).toEqual(["mods", "config"]);
  });

  it("syncFolders не обязателен", (): void => {
    expect(parseLauncherConfig(validToml)?.syncFolders).toBeUndefined();
  });

  it("отклоняет syncFolders не-массивом", (): void => {
    expect(parseLauncherConfig(`${validToml}\nsyncFolders = "mods"`)).toBeUndefined();
  });
});

describe("normalizeSyncFolders", (): void => {
  it("обрезает слэши и пробелы, нормализует разделители и убирает дубли", (): void => {
    expect(normalizeSyncFolders([" mods/ ", "/config", "config\\sub", "mods", "mods"])).toEqual([
      "mods",
      "config",
      "config/sub",
    ]);
  });

  it("отбрасывает пустые и небезопасные пути", (): void => {
    expect(normalizeSyncFolders(["", "/", "..", "a/../b", "./config", "config//sub"])).toEqual([]);
  });
});

describe("resolveSyncFolders", (): void => {
  it("по умолчанию выбирает mods", (): void => {
    expect(resolveSyncFolders()).toEqual(["mods"]);
  });

  it("сохраняет явный пустой список", (): void => {
    expect(resolveSyncFolders([])).toEqual([]);
  });

  it("нормализует переданный список", (): void => {
    expect(resolveSyncFolders([" mods/ ", "config\\sub", "mods"])).toEqual(["mods", "config/sub"]);
  });
});
