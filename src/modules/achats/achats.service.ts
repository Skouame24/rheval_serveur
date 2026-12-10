// ============================================================
// modules/achats/achats.service.ts — application Demandes d'achat
// ============================================================

import { Injectable } from "@nestjs/common";
import { PrismaAchatsService } from "../../prisma-achats/prisma-achats.service";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { AchatsAccesService } from "./achats-acces.service";

@Injectable()
export class AchatsService {
  constructor(
    private readonly prisma: PrismaAchatsService,
    private readonly acces: AchatsAccesService,
  ) {}

  /** Profil de l'utilisateur dans l'application : rôles, N+1, équipe */
  async moi(u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    const [roles, superieur, estResponsable, fiche] = await Promise.all([
      this.acces.roles(u),
      this.acces.superieurDe(u.id),
      this.acces.estResponsable(u.id),
      this.acces.fiche(u.id),
    ]);
    return {
      id: u.id,
      nom: fiche?.nom ?? u.nom ?? null,
      departement: fiche?.departement ?? null,
      poste: fiche?.poste ?? null,
      roles,
      superieur,
      estResponsable,
    };
  }

  /** Catégories d'articles proposées dans le formulaire */
  async categories() {
    this.prisma.verifierDisponible();
    return this.prisma.categories_article.findMany({
      where: { actif: true },
      orderBy: [{ ordre: "asc" }, { libelle: "asc" }],
      select: { id: true, code: true, libelle: true, validationRhRequise: true },
    });
  }
}
