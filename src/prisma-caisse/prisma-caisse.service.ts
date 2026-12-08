import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { PrismaClient } from "@prisma-caisse/client";

/**
 * Base de l'application Pièces de caisse (schéma PostgreSQL "caisse").
 * Sans DATABASE_CAISSE_URL, ou si l'URL ne vise pas le schéma "caisse",
 * l'API démarre quand même : seules les routes /caisse répondent 503.
 */
export function configurationCaisse(): { ok: boolean; raison?: string } {
  const url = process.env.DATABASE_CAISSE_URL;
  if (!url) return { ok: false, raison: "DATABASE_CAISSE_URL absente" };
  if (!/[?&]schema=caisse(&|$)/.test(url)) {
    return { ok: false, raison: "DATABASE_CAISSE_URL doit se terminer par &schema=caisse (protection des autres tables)" };
  }
  return { ok: true };
}

@Injectable()
export class PrismaCaisseService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaCaisseService.name);
  disponible = false;

  async onModuleInit() {
    const conf = configurationCaisse();
    if (!conf.ok) {
      this.logger.warn(`Application Pièces de caisse inactive : ${conf.raison}.`);
      return;
    }
    try {
      await this.$connect();
      this.disponible = true;
      this.logger.log("Connexion établie avec la base Pièces de caisse (schéma caisse)");
    } catch (err) {
      this.logger.error("Erreur de connexion à la base Pièces de caisse :", err);
    }
  }

  async onModuleDestroy() {
    if (this.disponible) await this.$disconnect();
  }

  verifierDisponible(): void {
    if (!this.disponible) {
      throw new ServiceUnavailableException("L'application Pièces de caisse n'est pas encore configurée sur ce serveur.");
    }
  }
}
