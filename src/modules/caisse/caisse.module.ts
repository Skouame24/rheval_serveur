import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { PrismaCaisseModule } from "../../prisma-caisse/prisma-caisse.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { CaisseController } from "./caisse.controller";
import { CaisseService } from "./caisse.service";
import { CaisseAccesService } from "./caisse-acces.service";
import { CaisseEvenementsService } from "./caisse-evenements.service";

/** Application Pièces de caisse (DFC) : avance et dépense de caisse */
@Module({
  imports: [PrismaModule, PrismaCaisseModule, NotificationsModule],
  controllers: [CaisseController],
  providers: [CaisseService, CaisseAccesService, CaisseEvenementsService],
})
export class CaisseModule {}
