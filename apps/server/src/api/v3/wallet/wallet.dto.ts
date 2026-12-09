import { ApiProperty } from '@nestjs/swagger';
import { QueryText } from '@/common/validators/query-fields';

export class GetWalletsByUsernameParamDTO {
  @ApiProperty()
  @QueryText(100)
  username: string;
}
