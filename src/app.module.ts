import { Module } from '@nestjs/common';
import { PrismaModule } from './prisma/prisma.module';
import { PrismaDemandesModule } from './prisma-demandes/prisma-demandes.module';
import { AuthModule } from './modules/auth/auth.module';
import { EmployeesModule } from './modules/employees/employees.module';
import { CyclesModule } from './modules/cycles/cycles.module';
import { ObjectivesModule } from './modules/objectives/objectives.module';
import { EvaluationsModule } from './modules/evaluations/evaluations.module';
import { RhModule } from './modules/rh/rh.module';
import { AdminModule } from './modules/admin/admin.module';
import { MailModule } from './modules/mail/mail.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AppController } from './app.controller';
import { PortailModule } from './modules/portail/portail.module';
import { DemandesRhModule } from './modules/demandes-rh/demandes-rh.module';
import { PrismaCaisseModule } from './prisma-caisse/prisma-caisse.module';
import { CaisseModule } from './modules/caisse/caisse.module';
import { PrismaAchatsModule } from './prisma-achats/prisma-achats.module';
import { AchatsModule } from './modules/achats/achats.module';

@Module({
  imports: [
    PrismaModule,
    PrismaDemandesModule,
    PrismaCaisseModule,
    PrismaAchatsModule,
    AuthModule,
    EmployeesModule,
    CyclesModule,
    ObjectivesModule,
    EvaluationsModule,
    RhModule,
    AdminModule,
    MailModule,
    NotificationsModule,
    DemandesRhModule,
    CaisseModule,
    AchatsModule,
    PortailModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
