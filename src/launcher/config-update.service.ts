import { existsSync, readFileSync } from "node:fs";
import { Injectable, Logger } from "@nestjs/common";
import { stringify as stringifyToml } from "smol-toml";
import { writeFileAtomicSync } from "../utils/fs";
import { CONFIG_FILE } from "./launcher-files";
import {
  parseLauncherConfig,
  resolveAdditiveFolders,
  resolveSyncFolders,
} from "./launcher.service";
import type { LauncherConfigDto } from "./dto/dto";

@Injectable()
export class ConfigUpdateService {
  private readonly logger = new Logger(ConfigUpdateService.name);

  update(dto: LauncherConfigDto): LauncherConfigDto {
    const storedConfig = this.readStoredConfig();
    const syncFolders = resolveSyncFolders(dto.syncFolders ?? storedConfig?.syncFolders);
    const additiveFolders = resolveAdditiveFolders(
      dto.additiveFolders ?? storedConfig?.additiveFolders,
      syncFolders,
    );
    writeFileAtomicSync(
      CONFIG_FILE,
      `${stringifyToml(launcherConfigFields(dto, syncFolders, additiveFolders))}\n`,
    );

    this.logger.log({ projectName: dto.projectName }, "Конфиг лаунчера обновлён");

    return { ...dto, syncFolders, additiveFolders };
  }

  private readStoredConfig(): LauncherConfigDto | undefined {
    if (!existsSync(CONFIG_FILE)) return undefined;

    try {
      return parseLauncherConfig(readFileSync(CONFIG_FILE, "utf-8"));
    } catch (error) {
      this.logger.warn({ err: error }, "Не удалось прочитать текущий config.toml");
      return undefined;
    }
  }
}

function launcherConfigFields(
  dto: LauncherConfigDto,
  syncFolders: string[],
  additiveFolders: string[],
): Record<string, unknown> {
  return {
    projectName: dto.projectName,
    mcVersion: dto.mcVersion,
    modLoader: dto.modLoader,
    loaderVersion: dto.loaderVersion,
    jvmArgs: dto.jvmArgs,
    minMemory: dto.minMemory,
    maxMemory: dto.maxMemory,
    online: dto.online,
    syncFolders,
    additiveFolders,
  };
}
