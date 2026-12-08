import { Global, Module } from "@nestjs/common";
import { PrismaCaisseService } from "./prisma-caisse.service";

@Global()
@Module({
  providers: [PrismaCaisseService],
  exports: [PrismaCaisseService],
})
export class PrismaCaisseModule {}
