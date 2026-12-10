import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { PrismaAchatsModule } from "../../prisma-achats/prisma-achats.module";
import { AchatsController } from "./achats.controller";
import { AchatsService } from "./achats.service";
import { AchatsAccesService } from "./achats-acces.service";

/** Application Demandes d'achat : besoin en matériel, du N+1 à la remise */
@Module({
  imports: [PrismaModule, PrismaAchatsModule],
  controllers: [AchatsController],
  providers: [AchatsService, AchatsAccesService],
})
export class AchatsModule {}
