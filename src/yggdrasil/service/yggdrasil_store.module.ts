import { Module } from "@nestjs/common";
import { AppConfigModule, AppConfigToken } from "../../config/app-config.provider";
import { createStoreByDriver, type AppConfigType } from "../../config/global-config";
import { MemoryDb } from "../../memory/memory-db";
import { MemoryModule } from "../../memory/memory.module";
import { YggdrasilMapTokenStore } from "../../memory/yggdrasil_map_store";
import {
  YggdrasilMapStore,
  YggdrasilStoreToken,
  YggdrasilTokenStoreToken,
  type IYggdrasilStore,
} from "./yggdrasil_store";
import { YggdrasilPostgresStore } from "./yggdrasil_postgres_store";

@Module({
  imports: [AppConfigModule, MemoryModule],
  providers: [
    {
      provide: YggdrasilStoreToken,
      useFactory: (config: AppConfigType, memoryDb: MemoryDb) =>
        createStoreByDriver<IYggdrasilStore>(config.DB_DRIVER, {
          sql: () => new YggdrasilPostgresStore(),
          map: () => new YggdrasilMapStore(memoryDb),
        }),
      inject: [AppConfigToken, MemoryDb],
    },
    {
      provide: YggdrasilTokenStoreToken,
      useFactory: (memoryDb: MemoryDb) => new YggdrasilMapTokenStore(memoryDb),
      inject: [MemoryDb],
    },
  ],
  exports: [YggdrasilStoreToken, YggdrasilTokenStoreToken],
})
export class YggdrasilProfileStoreModule {}
