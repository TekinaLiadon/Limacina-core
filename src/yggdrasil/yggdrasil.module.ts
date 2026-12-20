import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { YggdrasilController } from "./yggdrasil.controller";
import { YggdrasilService } from "./service/yggdrasil.service";
import { YggdrasilSessionStoreToken } from "./service/yggdrasil_store";
import { YggdrasilMapSessionStore } from "../memory/yggdrasil_map_store";
import { MemoryModule } from "../memory/memory.module";
import { MemoryDb } from "../memory/memory-db";
import { YggdrasilProfileStoreModule } from "./service/yggdrasil_store.module";
import { UserContentModule } from "../user-content/user-content.module";
import { AppConfigModule } from "../config/app-config.provider";

@Module({
  imports: [
    AppConfigModule,
    UserContentModule,
    MemoryModule,
    YggdrasilProfileStoreModule,
    JwtModule.register({}),
  ],
  controllers: [YggdrasilController],
  providers: [
    YggdrasilService,
    {
      provide: YggdrasilSessionStoreToken,
      useFactory: (db: MemoryDb) => new YggdrasilMapSessionStore(db),
      inject: [MemoryDb],
    },
  ],
  exports: [YggdrasilService],
})
export class YggdrasilModule {}
