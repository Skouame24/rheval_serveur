import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { PrismaClient } from "@prisma-achats/client";

/**
 * Base de l'application Demandes d'achat (schéma PostgreSQL "achats").
 * Sans DATABASE_ACHATS_URL, ou si l'URL ne vise pas le schéma "achats",
 * l'API démarre quand même : seules les routes /achats répondent 503.
 */
export function configurationAchats(): { ok: boolean; raison?: string } {
  const url = process.env.DATABASE_ACHATS_URL;
  if (!url) return { ok: false, raison: "DATABASE_ACHATS_URL absente" };
  if (!/[?&]schema=achats(&|$)/.test(url)) {
    return { ok: false, raison: "DATABASE_ACHATS_URL doit se terminer par &schema=achats (protection des autres tables)" };
  }
  return { ok: true };
}

@Injectable()
export class PrismaAchatsService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaAchatsService.name);
  disponible = false;

  constructor() {
    // Base distante (Neon) : une transaction qui enregistre un fichier et l'audit peut dépasser les 5 s par défaut
    super({ transactionOptions: { maxWait: 10_000, timeout: 30_000 } });
  }

  async onModuleInit() {
    const conf = configurationAchats();
    if (!conf.ok) {
      this.logger.warn(`Application Demandes d'achat inactive : ${conf.raison}.`);
      return;
    }
    try {
      await this.$connect();
      this.disponible = true;
      this.logger.log("Connexion établie avec la base Demandes d'achat (schéma achats)");
    } catch (err) {
      this.logger.error("Erreur de connexion à la base Demandes d'achat :", err);
    }
  }

  async onModuleDestroy() {
    if (this.disponible) await this.$disconnect();
  }

  verifierDisponible(): void {
    if (!this.disponible) {
      throw new ServiceUnavailableException("L'application Demandes d'achat n'est pas encore configurée sur ce serveur.");
    }
  }
}
