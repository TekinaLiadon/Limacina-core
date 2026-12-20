import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { ApiOperation, ApiResponse, ApiQuery, ApiTags } from "@nestjs/swagger";
import { Public } from "../../common/public.decorator";
import { LauncherService } from "../../launcher/launcher.service";
import { FileDto, fileListResponseSchema, FilesListQueryDto } from "../../files/dto/dto";
import {
  FILES_LIST_EXCLUDED_FOLDERS,
  FilesService,
  OPTIONAL_MODS_FOLDER,
  type FilesPage,
} from "../../files/files.service";

const TOTAL_COUNT_HEADER = {
  description: "Общее число записей по фильтру (для пагинации)",
  schema: { type: "integer" },
} as const;

@ApiTags("launcher_files")
@Public()
@Controller("launcher/files")
export class V1LauncherFilesController {
  constructor(
    private readonly filesService: FilesService,
    private readonly launcherService: LauncherService,
  ) {}

  @Get("list")
  @ApiOperation({
    summary: "Получить список файлов лаунчера",
    description:
      "Возвращает карту «путь → SHA-1 хеш» без папок mods, optional-mods, syncFolders и additiveFolders. " +
      "Сортировка по пути, пагинация опциональна: без limit/offset отдаётся весь список; " +
      "заголовок X-Total-Count содержит общее число записей.",
  })
  @ApiQuery({ name: "offset", required: false, example: 0, description: "Смещение от начала" })
  @ApiQuery({ name: "limit", required: false, example: 100, description: "Записей в ответе" })
  @ApiResponse({
    status: 200,
    description: "Текущий список файлов лаунчера",
    schema: fileListResponseSchema,
    headers: { "x-total-count": TOTAL_COUNT_HEADER },
  })
  getList(
    @Query() query: FilesListQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Record<string, string> {
    return this.respondWithFilesPage(
      this.filesService.getList(query.offset, query.limit, [
        ...FILES_LIST_EXCLUDED_FOLDERS,
        ...this.launcherService.getSyncFolders(),
        ...this.launcherService.getAdditiveFolders(),
      ]),
      reply,
    );
  }

  @Get("optional-mods")
  @ApiOperation({
    summary: "Получить список необязательных модов",
    description:
      "Возвращает карту «путь → SHA-1 хеш» для папки optional-mods. Необязательные моды ставятся " +
      "по желанию игрока и не входят в общий список файлов. Пагинация опциональна, " +
      "заголовок X-Total-Count содержит общее число записей.",
  })
  @ApiQuery({ name: "offset", required: false, example: 0, description: "Смещение от начала" })
  @ApiQuery({ name: "limit", required: false, example: 100, description: "Записей в ответе" })
  @ApiResponse({
    status: 200,
    description: "Текущий список необязательных модов",
    schema: fileListResponseSchema,
    headers: { "x-total-count": TOTAL_COUNT_HEADER },
  })
  getOptionalModsList(
    @Query() query: FilesListQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Record<string, string> {
    return this.respondWithFilesPage(
      this.filesService.getExtraList(OPTIONAL_MODS_FOLDER, query.offset, query.limit),
      reply,
    );
  }

  @Get("sync")
  @ApiOperation({
    summary: "Получить список обязательных для синхронизации файлов",
    description:
      "Возвращает карту «путь → SHA-1 хеш» для папок, перечисленных в config.toml (syncFolders); " +
      "по умолчанию в списке mods. Список папок расширяемый и меняется без релиза клиента. " +
      "Клиент полностью синхронизирует эти папки как моды: скачивает и обновляет файлы по хешу " +
      "и удаляет лишние файлы. Папки из syncFolders не входят в общий список файлов лаунчера. " +
      "Пагинация опциональна, заголовок X-Total-Count содержит общее число записей.",
  })
  @ApiQuery({ name: "offset", required: false, example: 0, description: "Смещение от начала" })
  @ApiQuery({ name: "limit", required: false, example: 100, description: "Записей в ответе" })
  @ApiResponse({
    status: 200,
    description: "Текущий список файлов из синхронизируемых папок",
    schema: fileListResponseSchema,
    headers: { "x-total-count": TOTAL_COUNT_HEADER },
  })
  getSyncList(
    @Query() query: FilesListQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Record<string, string> {
    return this.respondWithFilesPage(
      this.filesService.getFolderList(
        this.launcherService.getSyncFolders(),
        query.offset,
        query.limit,
      ),
      reply,
    );
  }

  @Get("additive")
  @ApiOperation({
    summary: "Получить список файлов для добавочной синхронизации",
    description:
      "Возвращает карту «путь → SHA-1 хеш» для папок, перечисленных в config.toml (additiveFolders). " +
      "Список папок расширяемый и меняется без релиза клиента. Клиент докачивает и обновляет файлы " +
      "по хешу, но не удаляет лишние файлы пользователя. Папки из additiveFolders не входят в общий " +
      "список файлов лаунчера. Пагинация опциональна, заголовок X-Total-Count содержит общее число записей.",
  })
  @ApiQuery({ name: "offset", required: false, example: 0, description: "Смещение от начала" })
  @ApiQuery({ name: "limit", required: false, example: 100, description: "Записей в ответе" })
  @ApiResponse({
    status: 200,
    description: "Текущий список файлов из папок добавочной синхронизации",
    schema: fileListResponseSchema,
    headers: { "x-total-count": TOTAL_COUNT_HEADER },
  })
  getAdditiveList(
    @Query() query: FilesListQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Record<string, string> {
    return this.respondWithFilesPage(
      this.filesService.getFolderList(
        this.launcherService.getAdditiveFolders(),
        query.offset,
        query.limit,
      ),
      reply,
    );
  }

  private respondWithFilesPage(page: FilesPage, reply: FastifyReply): Record<string, string> {
    reply.header("X-Total-Count", page.total);
    return page.files;
  }

  @Post("download")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Скачать файл лаунчера по пути" })
  @ApiResponse({ status: 200, description: "Файл по указаному урлу" })
  async sendFile(@Body() fileInfo: FileDto, @Res() reply: FastifyReply): Promise<void> {
    return this.filesService.sendFile(fileInfo, reply);
  }
}
