// ============================================================
// modules/achats/achats-acces.service.ts
// Qui a quel rôle dans les Demandes d'achat, qui est le N+1,
// et le journal d'audit (ajout seul).
// - ACHATS, FINANCE, AUDITEUR, ADMIN_ACHATS : attribués nominativement
//   dans la table habilitations (aucun nom en dur).
// - RH : rôle RH/DRH du portail, ou habilitation RH.
// - DG : le PDG reconnu par son poste, comme partout dans le portail.
// - N+1 : toujours lu dans l'annuaire commun, jamais saisi par le demandeur.
// ============================================================

import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma-achats/client";
import { PrismaService } from "../../prisma/prisma.service";
import { PrismaAchatsService } from "../../prisma-achats/prisma-achats.service";
import { estPdg, type UtilisateurAuth } from "../../common/auth/auth.constants";

export const ROLES_ACHATS = ["ACHATS", "FINANCE", "RH", "DG", "ADMIN_ACHATS", "AUDITEUR"] as const;
export type RoleAchats = (typeof ROLES_ACHATS)[number];

/** Rôles du portail qui valent le rôle RH dans les Demandes d'achat */
const ROLES_PORTAIL_RH = ["RH", "DRH"];

/** Client Prisma ou transaction en cours : l'audit s'écrit dans la même transaction que l'action */
type ClientAchats = Prisma.TransactionClient | PrismaAchatsService;

@Injectable()
export class AchatsAccesService {
  constructor(
    private readonly prisma: PrismaAchatsService,
    private readonly prismaShared: PrismaService,
  ) {}

  /** Rôles de l'utilisateur dans l'application (jamais lus depuis le client) */
  async roles(u: UtilisateurAuth): Promise<RoleAchats[]> {
    const h = await this.prisma.habilitations.findMany({
      where: { userId: u.id, actif: true },
      select: { role: true },
    });
    const roles = new Set<string>(h.map((x) => x.role));
    if (ROLES_PORTAIL_RH.includes(u.role)) roles.add("RH");
    if (u.pdg) roles.add("DG");
    // L'administrateur du portail paramètre l'application (il ne décide pas sur une demande à ce titre)
    if (u.pdg || u.role === "ADMIN") roles.add("ADMIN_ACHATS");
    return ROLES_ACHATS.filter((r) => roles.has(r));
  }

  /** Personnes qui détiennent un rôle (identifiants Microsoft) */
  async porteurs(role: RoleAchats | "N1"): Promise<string[]> {
    if (role === "N1") return [];
    const h = await this.prisma.habilitations.findMany({ where: { role, actif: true }, select: { userId: true } });
    const ids = new Set(h.map((x) => x.userId));
    if (role === "RH" || role === "DG" || role === "ADMIN_ACHATS") {
      const comptes = await this.prismaShared.utilisateurs_cache.findMany({
        where: role === "DG" ? undefined : { role: { in: role === "RH" ? ROLES_PORTAIL_RH : ["ADMIN"] } },
        select: { id_microsoft: true, poste: true, email: true },
      });
      for (const c of comptes) {
        if (role === "DG" ? estPdg(c.poste, c.email) : true) ids.add(c.id_microsoft);
      }
    }
    return [...ids];
  }

  async rechercherAnnuaire(q: string) {
    const terme = q.trim();
    if (terme.length < 2) return [];
    return this.prismaShared.utilisateurs_cache.findMany({
      where: { OR: [{ nom: { contains: terme, mode: "insensitive" } }, { email: { contains: terme, mode: "insensitive" } }] },
      select: { id_microsoft: true, nom: true, email: true, poste: true, departement: true },
      take: 15,
      orderBy: { nom: "asc" },
    });
  }

  /** Supérieur hiérarchique (N+1) lu dans le référentiel commun */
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

  /** Vrai si au moins une personne a cet utilisateur pour N+1 */
  async estResponsable(userId: string): Promise<boolean> {
    return (await this.prismaShared.utilisateurs_cache.count({ where: { managerId: userId } })) > 0;
  }

  async fiche(userId: string): Promise<{ nom: string | null; departement: string | null; poste: string | null } | null> {
    const c = await this.prismaShared.utilisateurs_cache.findUnique({
      where: { id_microsoft: userId },
      select: { nom: true, departement: true, poste: true },
    });
    return c ? { nom: c.nom, departement: c.departement, poste: c.poste } : null;
  }

  /** Journal d'audit : qui, quoi, quand, IP, avant, après — dans la transaction de l'action */
  async tracer(
    client: ClientAchats,
    e: {
      u: UtilisateurAuth;
      action: string;
      objet: string;
      objetId: string | null;
      ip?: string;
      agissantPourId?: string | null;
      avant?: unknown;
      apres?: unknown;
    },
  ): Promise<void> {
    await client.journal_audit.create({
      data: {
        acteurId: e.u.id,
        acteurNom: e.u.nom ?? e.u.email ?? null,
        agissantPourId: e.agissantPourId ?? null,
        action: e.action,
        objet: e.objet,
        objetId: e.objetId,
        ip: e.ip ?? null,
        avant: enJson(e.avant),
        apres: enJson(e.apres),
      },
    });
  }
}

/** JSON.stringify ne sait pas écrire les BigInt : on les écrit en texte (FCFA, sans perte) */
function enJson(v: unknown): Prisma.InputJsonValue | undefined {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as Prisma.InputJsonValue;
}
