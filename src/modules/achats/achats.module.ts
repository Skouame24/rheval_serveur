import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { PrismaAchatsModule } from "../../prisma-achats/prisma-achats.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { AchatsController } from "./achats.controller";
import { AchatsService } from "./achats.service";
import { AchatsAccesService } from "./achats-acces.service";
import { AchatsEvenementsService } from "./achats-evenements.service";

/** Application Demandes d'achat : besoin en matériel, du N+1 à la remise */
@Module({
  imports: [PrismaModule, PrismaAchatsModule, NotificationsModule],
  controllers: [AchatsController],
  providers: [AchatsService, AchatsAccesService, AchatsEvenementsService],
})
export class AchatsModule {}
