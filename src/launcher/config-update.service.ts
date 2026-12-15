import { existsSync, readFileSync } from "node:fs";
import { Injectable, Logger } from "@nestjs/common";
import { stringify as stringifyToml } from "smol-toml";
import { writeFileAtomicSync } from "../utils/fs";
import { CONFIG_FILE } from "./launcher-files";
import { normalizeSyncFolders, parseLauncherConfig, resolveSyncFolders } from "./launcher.service";
import type { LauncherConfigDto } from "./dto/dto";

@Injectable()
export class ConfigUpdateService {
  private readonly logger = new Logger(ConfigUpdateService.name);

  update(dto: LauncherConfigDto): LauncherConfigDto {
    const syncFolders = this.resolveSyncFolders(dto);
    writeFileAtomicSync(CONFIG_FILE, `${stringifyToml(launcherConfigFields(dto, syncFolders))}\n`);

    this.logger.log({ projectName: dto.projectName }, "Конфиг лаунчера обновлён");

    return { ...dto, syncFolders };
  }

  private resolveSyncFolders(dto: LauncherConfigDto): string[] {
    if (dto.syncFolders !== undefined) return normalizeSyncFolders(dto.syncFolders);
    if (!existsSync(CONFIG_FILE)) return resolveSyncFolders();

    try {
      return resolveSyncFolders(
        parseLauncherConfig(readFileSync(CONFIG_FILE, "utf-8"))?.syncFolders,
      );
    } catch (error) {
      this.logger.warn({ err: error }, "Не удалось прочитать текущий syncFolders из config.toml");
      return resolveSyncFolders();
    }
  }
}

function launcherConfigFields(
  dto: LauncherConfigDto,
  syncFolders: string[],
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
  };
}
