// ============================================================
// modules/caisse/caisse-acces.service.ts
// Qui a quel rôle financier, qui doit agir à une étape,
// et le journal d'audit (ajout seul).
// Les rôles financiers sont attribués nominativement dans
// habilitations_caisse ; la Direction Générale est aussi reconnue
// comme partout dans le portail (PDG).
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { PrismaCaisseService } from "../../prisma-caisse/prisma-caisse.service";
import { estPdg, type UtilisateurAuth } from "../../common/auth/auth.constants";
import type { RoleFinance } from "./caisse.workflow";

/** Rôles qui voient toutes les demandes de caisse */
const ROLES_VISION_GLOBALE: string[] = ["TRESORIER", "DFC", "DG", "CAISSIER", "COMPTABLE", "ADMIN_CAISSE", "AUDITEUR"];

@Injectable()
export class CaisseAccesService {
  private readonly logger = new Logger(CaisseAccesService.name);

  constructor(
    private readonly prisma: PrismaCaisseService,
    private readonly prismaShared: PrismaService,
  ) {}

  /** Rôles financiers de l'utilisateur */
  async roles(u: UtilisateurAuth): Promise<string[]> {
    const h = await this.prisma.habilitations_caisse.findMany({
      where: { userId: u.id, actif: true },
      select: { role: true },
    });
    const roles = new Set(h.map((x) => x.role));
    if (u.pdg) roles.add("DG");
    // L'administrateur du portail peut paramétrer l'application (pas valider ni décaisser)
    if (u.pdg || u.role === "ADMIN") roles.add("ADMIN_CAISSE");
    return [...roles];
  }

  voitTout(roles: string[]): boolean {
    return roles.some((r) => ROLES_VISION_GLOBALE.includes(r));
  }

  estAdmin(roles: string[]): boolean {
    return roles.includes("ADMIN_CAISSE");
  }

  /** Personnes qui détiennent un rôle (la DG inclut le PDG reconnu par son poste) */
  async porteurs(role: RoleFinance | string): Promise<string[]> {
    const h = await this.prisma.habilitations_caisse.findMany({
      where: { role, actif: true },
      select: { userId: true },
    });
    const ids = new Set(h.map((x) => x.userId));
    if (role === "DG") {
      const comptes = await this.prismaShared.utilisateurs_cache.findMany({
        select: { id_microsoft: true, poste: true, email: true },
      });
      for (const c of comptes) if (estPdg(c.poste, c.email)) ids.add(c.id_microsoft);
    }
    return [...ids];
  }

  /** Supérieur hiérarchique (N+1) lu dans le référentiel commun, jamais saisi par le demandeur */
  async superieurDe(userId: string): Promise<{ id: string; nom: string | null } | null> {
    const moi = await this.prismaShared.utilisateurs_cache.findUnique({
      where: { id_microsoft: userId },
      select: { managerId: true },
    });
    if (!moi?.managerId) return null;
    const chef = await this.prismaShared.utilisateurs_cache.findUnique({
      where: { id_microsoft: moi.managerId },
      select: { id_microsoft: true, nom: true },
    });
    return chef ? { id: chef.id_microsoft, nom: chef.nom } : { id: moi.managerId, nom: null };
  }

  /** Vrai si au moins une personne a cet utilisateur pour N+1 : il valide les demandes de son équipe */
  async estResponsable(userId: string): Promise<boolean> {
    const n = await this.prismaShared.utilisateurs_cache.count({ where: { managerId: userId } });
    return n > 0;
  }

  async nomDe(userId: string): Promise<string | null> {
    const c = await this.prismaShared.utilisateurs_cache.findUnique({
      where: { id_microsoft: userId },
      select: { nom: true },
    });
    return c?.nom ?? null;
  }

  async rechercherAnnuaire(q: string) {
    const terme = q.trim();
    if (terme.length < 2) return [];
    return this.prismaShared.utilisateurs_cache.findMany({
      where: {
        OR: [
          { nom: { contains: terme, mode: "insensitive" } },
          { email: { contains: terme, mode: "insensitive" } },
        ],
      },
      select: { id_microsoft: true, nom: true, email: true, poste: true },
      take: 15,
      orderBy: { nom: "asc" },
    });
  }

  /** Journal d'audit : qui, quoi, quand, IP, avant, après. Ne bloque jamais l'action en cas d'échec. */
  async tracer(
    u: UtilisateurAuth,
    action: string,
    objet: string,
    objetId: string | null,
    ip: string | undefined,
    avant?: unknown,
    apres?: unknown,
  ): Promise<void> {
    try {
      await this.prisma.journal_audit_caisse.create({
        data: {
          acteurId: u.id,
          acteurNom: u.nom ?? u.email ?? null,
          action,
          objet,
          objetId,
          ip: ip ?? null,
          avant: avant === undefined ? undefined : (JSON.parse(JSON.stringify(avant, bigintEnNombre)) as object),
          apres: apres === undefined ? undefined : (JSON.parse(JSON.stringify(apres, bigintEnNombre)) as object),
        },
      });
    } catch (e) {
      this.logger.error(`Journal d'audit non écrit (${action} ${objet} ${objetId}) : ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** JSON.stringify ne sait pas écrire les BigInt : on les rend en nombres (FCFA, sans perte) */
export function bigintEnNombre(_cle: string, valeur: unknown): unknown {
  return typeof valeur === "bigint" ? Number(valeur) : valeur;
}
