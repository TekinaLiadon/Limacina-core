import { join } from "node:path";
import { Module } from "@nestjs/common";
import { CacheStoreToken, type ICacheStore } from "../cache/cache_store";
import { CacheModule } from "../cache/cache.module";
import { UPLOAD_TMP_DIR } from "../launcher/launcher-files";
import { FilesService, LAUNCHER_DIR, OPTIONAL_MODS_FOLDER } from "./files.service";
import { ModsService, OPTIONAL_MODS_CACHE_KEY, OPTIONAL_MODS_LOCK_KEY } from "./mods.service";
import { StartupSweepService } from "./startup-sweep.service";

export const OPTIONAL_MODS_SERVICE = "OPTIONAL_MODS_SERVICE";

@Module({
  imports: [CacheModule],
  providers: [
    FilesService,
    ModsService,
    StartupSweepService,
    {
      provide: OPTIONAL_MODS_SERVICE,
      inject: [CacheStoreToken],
      useFactory: (cache: ICacheStore): ModsService =>
        new ModsService(cache, join(LAUNCHER_DIR, OPTIONAL_MODS_FOLDER), UPLOAD_TMP_DIR, {
          cacheKey: OPTIONAL_MODS_CACHE_KEY,
          lockKey: OPTIONAL_MODS_LOCK_KEY,
        }),
    },
  ],
  exports: [FilesService, ModsService, OPTIONAL_MODS_SERVICE],
})
export class FilesModule {}
