import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsInt } from "class-validator";
import { validationMessages } from "../../common/validation-messages";
import { SKIN_MODELS } from "../../utils/texture";
import { MODEL_FORMATS } from "../../utils/model-formats";

export class UserContentItemDto {
  @ApiPropertyOptional({ example: 1, description: "null для скина по умолчанию" })
  id!: number | null;

  @ApiProperty({ example: "http://localhost:3005/textures/a1b2c3d4.png" })
  url!: string;

  @ApiPropertyOptional({
    example: "slim",
    enum: SKIN_MODELS,
    description: "Модель рук скина (только для скинов)",
  })
  model?: string | null;

  @ApiPropertyOptional({
    example: false,
    description: "Активен ли скин (только для скинов; дефолтный скин всегда активен)",
  })
  active?: boolean;

  @ApiPropertyOptional({
    example: "cpm",
    enum: MODEL_FORMATS,
    description: "Формат модели (только для моделей)",
  })
  format?: string;

  @ApiPropertyOptional({
    example: "2026-12-12T10:00:00.000Z",
    description: "Дата загрузки записи",
  })
  createdAt?: string | null;
}

export class UserContentUploadResponseDto {
  @ApiProperty({ example: 1 })
  id!: number;

  @ApiProperty({ example: "http://localhost:3005/textures/a1b2c3d4.png" })
  url!: string;

  @ApiPropertyOptional({
    example: "cpm",
    enum: MODEL_FORMATS,
    description: "Формат загруженной модели (только для моделей)",
  })
  format?: string;
}

export class SetActiveSkinDto {
  @IsInt({ message: validationMessages.int("id") })
  @ApiProperty({ example: 1, description: "ID скина из списка скинов" })
  id!: number;
}
