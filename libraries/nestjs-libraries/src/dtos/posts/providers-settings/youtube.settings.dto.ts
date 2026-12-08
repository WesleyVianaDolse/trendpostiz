import {
  IsArray,
  IsDefined,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';
import { Type } from 'class-transformer';

const paidProductPlacementChoices = ['yes', 'no'] as const;
type PaidProductPlacement = (typeof paidProductPlacementChoices)[number];

export function isYoutubePaidProductPlacement(
  value: unknown
): value is PaidProductPlacement {
  return paidProductPlacementChoices.some((choice) => choice === value);
}

export class YoutubeTagsSettings {
  @IsString()
  value: string;

  @IsString()
  label: string;
}

export class YoutubeSettingsDto {
  // Preview/editor intent only; YouTube determines Shorts classification.
  @IsOptional()
  @IsIn(['standard', 'short'])
  thumbnailLayout?: 'standard' | 'short';

  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @IsDefined()
  title: string;

  @IsIn(['public', 'private', 'unlisted'])
  @IsDefined()
  type: string;

  @IsIn(['yes', 'no'])
  @IsOptional()
  selfDeclaredMadeForKids?: 'no' | 'yes';

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(paidProductPlacementChoices)
  hasPaidProductPlacement?: PaidProductPlacement;

  @IsOptional()
  @ValidateNested()
  @Type(() => MediaDto)
  thumbnail?: MediaDto;

  @IsArray()
  @IsOptional()
  @ValidateNested()
  @Type(() => YoutubeTagsSettings)
  tags: YoutubeTagsSettings[];
}
