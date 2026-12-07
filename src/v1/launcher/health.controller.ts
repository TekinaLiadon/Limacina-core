import { Controller, Get } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Public } from "../../common/public.decorator";
import { SuccessResponseDto } from "../../common/dto/dto";

@ApiTags("launcher_health")
@Public()
@Controller("launcher/health")
export class V1LauncherHealthController {
  @Get()
  @ApiOperation({
    summary: "Проба доступности лаунчер-сервера",
    description:
      "Лёгкая публичная проба: отвечает 200 без авторизации, не читает файлы, конфиг и БД. " +
      "Лаунчер пингует её раз в 30 секунд; любой не-2xx ответ клиент трактует как «сервер недоступен». " +
      "Тело ответа клиентом не анализируется.",
  })
  @ApiOkResponse({ type: SuccessResponseDto })
  getHealth(): SuccessResponseDto {
    return { success: true };
  }
}
