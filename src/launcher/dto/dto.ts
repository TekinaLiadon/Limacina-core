import { ApiProperty, getSchemaPath } from "@nestjs/swagger";
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString } from "class-validator";
import { validationMessages } from "../../common/validation-messages";

export class UpdaterPlatformReleaseDto {
  @ApiProperty({
    description: "URL артефакта релиза (раздаётся статикой из public/releases)",
    example: "http://localhost:3005/releases/1.2.3/Limacina-1.2.3-windows-x86_64.exe",
  })
  url!: string;

  @ApiProperty({
    description: "Minisign-подпись артефакта — содержимое .sig-файла рядом с артефактом",
    example: "untrusted comment: signature from ed25519 key\nRWQ...",
  })
  signature!: string;
}

export class UpdaterLatestDto {
  @ApiProperty({ description: "Версия релиза", example: "1.2.3" })
  version!: string;

  @ApiProperty({
    description: "Дата публикации релиза (RFC 3339, по времени артефактов на сервере)",
    example: "2026-09-15T18:00:00.000Z",
  })
  pub_date!: string;

  @ApiProperty({
    description:
      "Артефакты по платформам; ключи — цели tauri-plugin-updater (windows-x86_64, darwin-aarch64, ...)",
    type: "object",
    additionalProperties: { $ref: getSchemaPath(UpdaterPlatformReleaseDto) },
  })
  platforms!: Record<string, UpdaterPlatformReleaseDto>;
}

export class UpdaterReleaseInfoDto {
  @ApiProperty({ description: "Версия релиза", example: "1.2.3" })
  version!: string;

  @ApiProperty({
    description: "Дата публикации релиза (RFC 3339, по времени артефактов на сервере)",
    example: "2026-09-15T18:00:00.000Z",
  })
  pubDate!: string;

  @ApiProperty({
    type: [String],
    description: "Платформы с полной парой артефакт+подпись",
    example: ["windows-x86_64"],
  })
  platforms!: string[];
}

export class UpdaterReleasesListDto {
  @ApiProperty({
    type: [UpdaterReleaseInfoDto],
    description: "Релизы лаунчера (от новых к старым)",
  })
  releases!: UpdaterReleaseInfoDto[];
}

export class LauncherConfigDto {
  @ApiProperty({ description: "Название проекта", example: "Cordelia" })
  @IsString({ message: validationMessages.string("projectName") })
  projectName!: string;

  @ApiProperty({ description: "Версия Minecraft", example: "1.21.1" })
  @IsString({ message: validationMessages.string("mcVersion") })
  mcVersion!: string;

  @ApiProperty({ description: "Тип загрузчика модов", example: "neoforge" })
  @IsString({ message: validationMessages.string("modLoader") })
  modLoader!: string;

  @ApiProperty({ description: "Версия загрузчика", example: "21.1.234" })
  @IsString({ message: validationMessages.string("loaderVersion") })
  loaderVersion!: string;

  @ApiProperty({ description: "Аргументы JVM", type: [String], example: [] })
  @IsArray({ message: validationMessages.array("jvmArgs") })
  @IsString({ each: true, message: validationMessages.arrayItemString("jvmArgs") })
  jvmArgs!: string[];

  @ApiProperty({ description: "Минимальный объём памяти", example: "-Xms512M" })
  @IsString({ message: validationMessages.string("minMemory") })
  minMemory!: string;

  @ApiProperty({ description: "Максимальный объём памяти", example: "-Xmx2560M" })
  @IsString({ message: validationMessages.string("maxMemory") })
  maxMemory!: string;

  @ApiProperty({ description: "Онлайн-режим", example: true })
  @IsBoolean({ message: validationMessages.boolean("online") })
  online!: boolean;

  @ApiProperty({
    required: false,
    type: [String],
    example: ["mods", "config"],
    description:
      "Папки внутри public/launcher, которые синхронизируются у клиента как моды: файлы скачиваются " +
      "и обновляются по хешу, лишние файлы в этих папках удаляются. Список расширяемый: новые папки " +
      "добавляются без изменения кода. По умолчанию — mods.",
  })
  @IsOptional()
  @IsArray({ message: validationMessages.array("syncFolders") })
  @ArrayMaxSize(100, { message: validationMessages.max("syncFolders", 100) })
  @IsString({ each: true, message: validationMessages.arrayItemString("syncFolders") })
  syncFolders?: string[];

  @ApiProperty({
    required: false,
    type: [String],
    example: ["config", "resourcepacks"],
    description:
      "Папки внутри public/launcher, которые синхронизируются у клиента добавочно: файлы скачиваются " +
      "и обновляются по хешу, лишние файлы пользователя в этих папках не удаляются. Список расширяемый: " +
      "новые папки добавляются без изменения кода. По умолчанию — пустой список. Папки из syncFolders " +
      "имеют приоритет и не попадают в additiveFolders.",
  })
  @IsOptional()
  @IsArray({ message: validationMessages.array("additiveFolders") })
  @ArrayMaxSize(100, { message: validationMessages.max("additiveFolders", 100) })
  @IsString({ each: true, message: validationMessages.arrayItemString("additiveFolders") })
  additiveFolders?: string[];
}

export class LauncherReleaseResponseDto {
  @ApiProperty({ example: "1.2.3", description: "Версия опубликованного релиза" })
  version!: string;

  @ApiProperty({
    type: [String],
    example: ["windows-x86_64", "darwin-aarch64"],
    description: "Платформы релиза, опубликованные этим запросом (ключи tauri-plugin-updater)",
  })
  published!: string[];
}
