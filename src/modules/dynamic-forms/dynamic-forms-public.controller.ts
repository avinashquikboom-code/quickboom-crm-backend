import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { memoryStorage } from 'multer';
import { Public } from '../../common/decorators/public.decorator';
import { PublicSubmitFormDto } from './dto/dynamic-forms.dto';
import { DynamicFormsService } from './dynamic-forms.service';

@ApiTags('Dynamic Forms (Public)')
@Public()
@Controller('public/forms')
export class DynamicFormsPublicController {
  constructor(private readonly service: DynamicFormsService) {}

  @Get(':slug')
  @ApiOperation({ summary: 'Fetch published form schema by slug for public rendering' })
  getPublicForm(@Param('slug') slug: string) {
    return this.service.getPublicFormBySlug(slug);
  }

  @Post(':slug/upload')
  @ApiOperation({ summary: 'Upload an image/video/document attachment for a public form' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  uploadPublicFile(
    @Param('slug') slug: string,
    @UploadedFile() file: Express.Multer.File,
    @Query('fieldKey') fieldKey?: string,
  ) {
    return this.service.uploadPublicFile(slug, file, fieldKey || 'attachment');
  }

  @Post(':slug/submit')
  @ApiOperation({ summary: 'Submit a public form response' })
  submitPublicForm(
    @Param('slug') slug: string,
    @Body() dto: PublicSubmitFormDto,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.ip ||
      null;
    const userAgent = (req.headers['user-agent'] as string) || null;
    return this.service.submitPublicForm(slug, dto, ipAddress, userAgent);
  }
}
