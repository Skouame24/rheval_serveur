import { Global, Module } from "@nestjs/common";
import { PrismaAchatsService } from "./prisma-achats.service";

@Global()
@Module({
  providers: [PrismaAchatsService],
  exports: [PrismaAchatsService],
})
export class PrismaAchatsModule {}
