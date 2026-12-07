import { BadRequestException } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { MAX_TEXTURE_BYTES } from "../utils/texture";
import { MODEL_MAX_UPLOAD_BYTES } from "../utils/model-formats";
import { drainFilePart, readFilePart, streamLimitBytes } from "../utils/multipart-file";

export const TEXTURE_UPLOAD_LIMIT_BYTES = streamLimitBytes(MAX_TEXTURE_BYTES);
export const MODEL_UPLOAD_LIMIT_BYTES = streamLimitBytes(MODEL_MAX_UPLOAD_BYTES);

export interface ParsedContentUpload {
  file: Uint8Array;
  format?: string;
}

export async function parseContentUpload(
  request: FastifyRequest,
  maxBytes: number,
): Promise<ParsedContentUpload> {
  const parts = request.parts({ limits: { fileSize: maxBytes } });
  let file: Uint8Array | undefined;
  let format: string | undefined;
  for await (const part of parts) {
    if (part.type !== "file") {
      if (part.fieldname === "format" && typeof part.value === "string") {
        format = part.value;
      }
      continue;
    }
    if (file !== undefined) {
      await drainFilePart(part);
      throw new BadRequestException("Ожидается ровно один файл");
    }
    file = await readFilePart(part, maxBytes);
  }
  if (file === undefined) {
    throw new BadRequestException("Файл не загружен");
  }
  if (format === undefined) {
    return { file };
  }
  return { file, format };
}
