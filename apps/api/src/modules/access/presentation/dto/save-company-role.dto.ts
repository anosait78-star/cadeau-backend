import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";

/** Create/replace payload for a company-defined role. Availability is checked server-side. */
export class SaveCompanyRoleDto {
  @ApiProperty({ maxLength: 80, example: "Night shift" })
  @IsString()
  @MaxLength(80)
  name!: string;

  @ApiPropertyOptional({ maxLength: 300, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string | null;

  @ApiProperty({ type: [String], example: ["orders.read", "orders.manage"] })
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  permissionKeys!: string[];
}
