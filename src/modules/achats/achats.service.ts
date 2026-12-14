// ============================================================
// modules/achats/achats.service.ts — application Demandes d'achat
// Saisie du besoin, circuit N+1 → RH → chiffrage → Finance (→ DG),
// bon de commande, réception, remise.
// Chaque contrôle d'autorisation est fait ici, côté serveur :
// l'interface n'affiche que les actions renvoyées par `actions`.
// Toute transition passe par `transitionner` (verrou de version,
// historique, audit dans la même transaction).
// ============================================================

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash } from "crypto";
import type { Prisma } from "@prisma-achats/client";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { PrismaAchatsService } from "../../prisma-achats/prisma-achats.service";
import { AchatsAccesService, ROLES_ACHATS, type RoleAchats } from "./achats-acces.service";
import { AchatsEvenementsService, formatFcfa, type DemandeEvenement } from "./achats-evenements.service";
import {
  LIBELLE_ROLE,
  STATUTS_CLOS,
  TransitionInterdite,
  apresAccord,
  apresAnnulation,
  apresBonCommande,
  apresReception,
  apresRejet,
  apresRemise,
  apresRetour,
  apresRevisionChiffrage,
  apresSoumission,
  dansTolerance,
  estAnnulable,
  estModifiable,
  etapeApplicable,
  etapeParOrdre,
  etatEtape,
  lireMontant,
  motifValide,
  refusDecision,
  type CibleRetour,
  type ContexteDemande,
  type Decision,
  type EtapeFigee,
  type Position,
  type RoleEtape,
  type Statut,
} from "./achats.workflow";

export interface FichierRecu {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface SaisieLigne {
  categorieId?: string;
  designation?: string;
  quantite?: unknown;
  specifications?: string;
}

export interface SaisieDemande {
  beneficiaireId?: string;
  justification?: string;
  urgence?: string;
  dateSouhaitee?: string | null;
  lignes?: SaisieLigne[];
}

type Tx = Prisma.TransactionClient;

const URGENCES = ["BASSE", "NORMALE", "HAUTE", "CRITIQUE"] as const;
const CONFORMITES = ["CONFORME", "NON_CONFORME", "PARTIELLE"] as const;
/** Rôles qui voient toutes les demandes */
const VISION_GLOBALE: RoleAchats[] = ["RH", "ACHATS", "FINANCE", "DG", "AUDITEUR", "ADMIN_ACHATS"];
/** Rôles qui voient le prix à tout moment */
const ROLES_PRIX: RoleAchats[] = ["ACHATS", "FINANCE", "AUDITEUR", "ADMIN_ACHATS", "DG"];
const STATUTS_PRIX_PUBLIC: string[] = ["APPROUVEE", "COMMANDEE", "RECEPTIONNEE", "LIVREE"];
const MAX_LIGNES = 30;

/** Le contenu du fichier doit correspondre au format annoncé (pas seulement l'extension) */
function signatureValide(mime: string, b: Buffer): boolean {
  if (mime === "application/pdf") return b.subarray(0, 4).toString("latin1") === "%PDF";
  if (mime === "image/png") return b[0] === 0x89 && b.subarray(1, 4).toString("latin1") === "PNG";
  if (mime === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return false;
}

function nomPropre(original: string): string {
  // multer lit les noms en latin1 : on les relit en UTF-8 (accents)
  return Buffer.from(original, "latin1").toString("utf8").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "document";
}

/** Les BigInt (FCFA) partent en nombres : sans perte jusqu'à 9 millions de milliards */
function versJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? Number(x) : x))) as T;
}

function dateDuJour(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

function lireDate(v: unknown, champ: string): Date | null {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new BadRequestException(`${champ} : date invalide.`);
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${champ} : date invalide.`);
  return d;
}

const INCLUSIONS = {
  lignes: { orderBy: { ordre: "asc" as const }, include: { categorie: { select: { id: true, code: true, libelle: true, validationRhRequise: true } } } },
  validations: { orderBy: { createdAt: "asc" as const } },
  historique: { orderBy: { createdAt: "asc" as const } },
  chiffrages: { orderBy: { createdAt: "asc" as const } },
  engagements: { orderBy: { createdAt: "asc" as const }, include: { ligne: { select: { id: true, code: true, libelle: true, exercice: true } } } },
  bonsCommande: { orderBy: { createdAt: "asc" as const }, include: { receptions: { orderBy: { createdAt: "asc" as const } } } },
  remises: true,
  pieces: { orderBy: { createdAt: "asc" as const }, select: { id: true, type: true, nomFichier: true, mimeType: true, tailleOctets: true, hashSha256: true, chiffrageId: true, deposeParNom: true, createdAt: true } },
  circuit: { include: { etapes: { orderBy: { ordre: "asc" as const } } } },
} satisfies Prisma.demandes_besoinInclude;

type DemandeComplete = Prisma.demandes_besoinGetPayload<{ include: typeof INCLUSIONS }>;

@Injectable()
export class AchatsService {
  constructor(
    private readonly prisma: PrismaAchatsService,
    private readonly acces: AchatsAccesService,
    private readonly evenements: AchatsEvenementsService,
  ) {}

  // ───────────── Profil et référentiels ─────────────

  async moi(u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    const [roles, superieur, estResponsable, fiche] = await Promise.all([
      this.acces.roles(u),
      this.acces.superieurDe(u.id),
      this.acces.estResponsable(u.id),
      this.acces.fiche(u.id),
    ]);
    return { id: u.id, nom: fiche?.nom ?? u.nom ?? null, departement: fiche?.departement ?? null, poste: fiche?.poste ?? null, roles, superieur, estResponsable };
  }

  async categories() {
    this.prisma.verifierDisponible();
    return this.prisma.categories_article.findMany({
      where: { actif: true },
      orderBy: [{ ordre: "asc" }, { libelle: "asc" }],
      select: { id: true, code: true, libelle: true, validationRhRequise: true },
    });
  }

  async annuaire(q: string) {
    this.prisma.verifierDisponible();
    return this.acces.rechercherAnnuaire(q);
  }

  private async parametre<T>(cle: string, defaut: T): Promise<T> {
    const p = await this.prisma.parametres.findUnique({ where: { cle } });
    return p ? (p.valeur as T) : defaut;
  }

  // ───────────── Lecture ─────────────

  private etapes(d: DemandeComplete): EtapeFigee[] {
    return (d.circuit?.etapes ?? []).map((e) => ({
      ordre: e.ordre,
      code: e.code,
      role: e.role as RoleEtape,
      statut: e.statutAssocie as Statut,
      conditionRh: e.conditionRh,
      seuilMin: e.seuilMin,
    }));
  }

  private contexte(d: DemandeComplete): ContexteDemande {
    return { rhRequise: d.lignes.some((l) => l.categorie.validationRhRequise), montant: d.montantRetenu };
  }

  private chiffrageActif(d: DemandeComplete) {
    return d.chiffrages.find((c) => c.actif) ?? null;
  }

  private async charger(id: string): Promise<DemandeComplete> {
    this.prisma.verifierDisponible();
    const d = await this.prisma.demandes_besoin.findUnique({ where: { id }, include: INCLUSIONS });
    if (!d) throw new NotFoundException("Demande introuvable.");
    return d;
  }

  private visible(d: DemandeComplete, u: UtilisateurAuth, roles: RoleAchats[]): boolean {
    if (d.demandeurId === u.id || d.beneficiaireId === u.id || d.superieurId === u.id) return true;
    if (d.validations.some((v) => v.valideurId === u.id)) return true;
    // Un brouillon reste privé
    return d.statut !== "BROUILLON" && roles.some((r) => VISION_GLOBALE.includes(r));
  }

  private async demandeVisible(id: string, u: UtilisateurAuth, roles?: RoleAchats[]) {
    const d = await this.charger(id);
    const r = roles ?? (await this.acces.roles(u));
    if (!this.visible(d, u, r)) throw new NotFoundException("Demande introuvable.");
    return { d, roles: r };
  }

  /** Actions permises à u sur la demande (le serveur les revérifie toutes à l'exécution) */
  private actions(d: DemandeComplete, u: UtilisateurAuth, roles: RoleAchats[]): string[] {
    const a: string[] = [];
    const statut = d.statut as Statut;
    const demandeur = d.demandeurId === u.id;
    if (demandeur && estModifiable(statut)) a.push("modifier", "soumettre");
    if (demandeur && estAnnulable(statut)) a.push("annuler");
    const etape = etapeParOrdre(this.etapes(d), d.etapeCourante);
    const refus = refusDecision(
      { statut, demandeurId: d.demandeurId, beneficiaireId: d.beneficiaireId, superieurId: d.superieurId, acheteurId: this.chiffrageActif(d)?.acheteurId ?? null },
      etape,
      { id: u.id, roles },
    );
    if (!refus && etape) {
      if (etape.role === "ACHATS") a.push("chiffrer");
      else if (etape.role === "FINANCE") a.push("deciderFinance");
      else a.push("decider");
    }
    const achatsHorsDemande = roles.includes("ACHATS") && !demandeur && d.beneficiaireId !== u.id;
    if (achatsHorsDemande && statut === "APPROUVEE") a.push("emettreBc", "revoirChiffrage");
    if (achatsHorsDemande && statut === "COMMANDEE") a.push("receptionner");
    if (achatsHorsDemande && statut === "RECEPTIONNEE") a.push("remettre");
    return a;
  }

  /** Frise « suivi comme un colis » : étapes du circuit puis commande, réception, remise */
  private suivi(d: DemandeComplete) {
    const etapes = this.etapes(d);
    const ctx = this.contexte(d);
    const pos: Position = { statut: d.statut as Statut, etapeCourante: d.etapeCourante };
    const derniereDecision = (ordre: number) => {
      const e = d.circuit?.etapes.find((x) => x.ordre === ordre);
      return [...d.validations].reverse().find((v) => v.etapeId === e?.id && v.decision === "VALIDE") ?? null;
    };
    const clos = ["REJETEE", "ANNULEE", "EXPIREE"].includes(d.statut);
    const brouillon = d.statut === "BROUILLON" || d.statut === "RETOURNEE";
    const circuit = etapes.map((e) => {
      const etat = brouillon ? (etapeApplicable(e, ctx) ? "A_VENIR" : "NON_REQUISE") : etatEtape(e, pos, etapes, ctx);
      const v = etat === "FAITE" ? derniereDecision(e.ordre) : null;
      const acteur = e.role === "N1" ? d.superieurNom : null;
      return { cle: e.code, role: e.role, libelle: LIBELLE_ROLE[e.role], etat, acteurNom: v?.valideurNom ?? acteur, date: v?.createdAt ?? null };
    });
    const bc = d.bonsCommande[d.bonsCommande.length - 1] ?? null;
    const reception = bc?.receptions.find((r) => r.conformite === "CONFORME") ?? null;
    const remise = d.remises[d.remises.length - 1] ?? null;
    const etatAval = (fait: boolean, enCours: boolean) => (fait ? "FAITE" : clos || brouillon ? "A_VENIR" : enCours ? "EN_COURS" : "A_VENIR");
    return [
      { cle: "DEMANDE", role: null, libelle: "Demande", etat: d.soumiseLe ? "FAITE" : "EN_COURS", acteurNom: d.demandeurNom, date: d.soumiseLe },
      ...circuit,
      { cle: "COMMANDE", role: "ACHATS", libelle: "Commande", etat: etatAval(!!bc, d.statut === "APPROUVEE"), acteurNom: bc?.emisParNom ?? null, date: bc?.createdAt ?? null },
      { cle: "RECEPTION", role: "ACHATS", libelle: "Réception", etat: etatAval(!!reception, d.statut === "COMMANDEE"), acteurNom: reception?.receptionneParNom ?? null, date: reception?.createdAt ?? null },
      { cle: "REMISE", role: "ACHATS", libelle: "Remise", etat: etatAval(!!remise, d.statut === "RECEPTIONNEE"), acteurNom: remise?.remisParNom ?? null, date: remise?.createdAt ?? null },
    ];
  }

  /** Qui doit agir maintenant, en clair */
  private prochainActeur(d: DemandeComplete): string | null {
    switch (d.statut) {
      case "BROUILLON":
        return "Vous : la demande n'est pas encore envoyée";
      case "RETOURNEE":
        return `${d.demandeurNom ?? "Le demandeur"} : corriger puis renvoyer`;
      case "EN_VALIDATION_N1":
        return `${d.superieurNom ?? "Le N+1"} (N+1)`;
      case "EN_VALIDATION_RH":
        return "Ressources humaines";
      case "EN_CHIFFRAGE":
        return "Service Achats (chiffrage)";
      case "EN_VALIDATION_FINANCE":
        return "Finance (budget)";
      case "EN_VALIDATION_DG":
        return "Direction générale";
      case "APPROUVEE":
        return "Service Achats (commande)";
      case "COMMANDEE":
        return "Service Achats (réception)";
      case "RECEPTIONNEE":
        return "Service Achats (remise)";
      default:
        return null;
    }
  }

  private resume(d: DemandeComplete) {
    const objet = d.lignes.map((l) => (l.quantite > 1 ? `${l.designation} ×${l.quantite}` : l.designation)).join(", ");
    return {
      id: d.id,
      numero: d.numero,
      statut: d.statut,
      objet,
      urgence: d.urgence,
      demandeurId: d.demandeurId,
      demandeurNom: d.demandeurNom,
      beneficiaireId: d.beneficiaireId,
      beneficiaireNom: d.beneficiaireNom,
      superieurNom: d.superieurNom,
      departement: d.departement,
      dateSouhaitee: d.dateSouhaitee,
      montantRetenu: d.montantRetenu,
      montantFige: d.montantFige,
      soumiseLe: d.soumiseLe,
      clotureeLe: d.clotureeLe,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      prochainActeur: this.prochainActeur(d),
      suivi: this.suivi(d),
    };
  }

  /** Le prix n'est connu du demandeur (et du N+1, des RH) qu'une fois le budget validé */
  private prixVisible(d: { statut: string }, roles: RoleAchats[]) {
    return roles.some((r) => ROLES_PRIX.includes(r)) || STATUTS_PRIX_PUBLIC.includes(d.statut);
  }

  private resumePour(d: DemandeComplete, roles: RoleAchats[]) {
    const r = this.resume(d);
    return this.prixVisible(d, roles) ? r : { ...r, montantRetenu: null, montantFige: null };
  }

  async detail(id: string, u: UtilisateurAuth) {
    const { d, roles } = await this.demandeVisible(id, u);
    const prive = roles.some((r) => ROLES_PRIX.includes(r));
    const prixVisible = this.prixVisible(d, roles);
    const motifs = new Map(d.validations.map((v) => [v.createdAt.getTime(), v]));
    const historique = d.historique.map((h) => {
      const v = [...motifs.values()].find((x) => Math.abs(x.createdAt.getTime() - h.createdAt.getTime()) < 2000 && x.valideurId === h.acteurId);
      return { id: h.id, de: h.de, vers: h.vers, action: h.action, acteurNom: h.acteurNom, date: h.createdAt, motif: v?.motif ?? null, decision: v?.decision ?? null };
    });
    const dernierRetour = [...d.validations].reverse().find((v) => v.decision !== "VALIDE");
    return versJson({
      ...this.resumePour(d, roles),
      justification: d.justification,
      lignes: d.lignes.map((l) => ({ id: l.id, categorie: l.categorie, designation: l.designation, quantite: l.quantite, specifications: l.specifications })),
      rhRequise: this.contexte(d).rhRequise,
      motifEnCours:
        (d.statut === "RETOURNEE" || d.statut === "REJETEE" || (d.statut === "EN_CHIFFRAGE" && dernierRetour?.cibleRetour === "ACHATS")) && dernierRetour
          ? { motif: dernierRetour.motif, par: dernierRetour.valideurNom, role: dernierRetour.role, date: dernierRetour.createdAt, decision: dernierRetour.decision }
          : null,
      historique,
      chiffrage: prixVisible ? this.chiffrageActif(d) : null,
      chiffragesPrecedents: prive ? d.chiffrages.filter((c) => !c.actif) : [],
      engagement: prixVisible ? d.engagements.find((e) => e.statut === "ACTIF") ?? null : null,
      bonCommande: d.bonsCommande[d.bonsCommande.length - 1] ?? null,
      receptions: d.bonsCommande.flatMap((b) => b.receptions),
      remise: d.remises[d.remises.length - 1] ?? null,
      pieces: d.pieces.filter((p) => prixVisible || p.type !== "DEVIS"),
      actions: this.actions(d, u, roles),
    });
  }

  /**
   * vue = mes (mes demandes et celles dont je suis bénéficiaire) · a-traiter (où j'ai une action)
   * · achats (travail du service Achats) · finance · toutes (rôles à vision globale)
   * · traitees (demandes des autres sur lesquelles j'ai agi)
   */
  async lister(u: UtilisateurAuth, vue: string) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    let where: Prisma.demandes_besoinWhereInput;
    if (vue === "mes") where = { OR: [{ demandeurId: u.id }, { beneficiaireId: u.id }] };
    else if (vue === "a-traiter") {
      const statuts: Statut[] = ["EN_VALIDATION_N1"];
      if (roles.includes("RH")) statuts.push("EN_VALIDATION_RH");
      if (roles.includes("ACHATS")) statuts.push("EN_CHIFFRAGE", "APPROUVEE", "COMMANDEE", "RECEPTIONNEE");
      if (roles.includes("FINANCE")) statuts.push("EN_VALIDATION_FINANCE");
      if (roles.includes("DG")) statuts.push("EN_VALIDATION_DG");
      where = { statut: { in: statuts } };
    } else if (vue === "achats") {
      if (!roles.includes("ACHATS") && !roles.includes("AUDITEUR") && !roles.includes("ADMIN_ACHATS")) throw new ForbiddenException("Réservé au service Achats.");
      where = { statut: { in: ["EN_CHIFFRAGE", "APPROUVEE", "COMMANDEE", "RECEPTIONNEE"] } };
    } else if (vue === "finance") {
      if (!roles.includes("FINANCE") && !roles.includes("AUDITEUR") && !roles.includes("ADMIN_ACHATS")) throw new ForbiddenException("Réservé à la Finance.");
      where = { statut: "EN_VALIDATION_FINANCE" };
    } else if (vue === "traitees") {
      // Ce que j'ai validé, renvoyé, chiffré, engagé… sur les demandes des autres
      where = { demandeurId: { not: u.id }, historique: { some: { acteurId: u.id } } };
    } else if (vue === "toutes") {
      if (!roles.some((r) => VISION_GLOBALE.includes(r))) throw new ForbiddenException("Vous ne pouvez voir que vos demandes.");
      where = { statut: { not: "BROUILLON" } };
    } else throw new BadRequestException("Vue inconnue.");

    const liste = await this.prisma.demandes_besoin.findMany({ where, include: INCLUSIONS, orderBy: { updatedAt: "desc" }, take: 300 });
    const visibles = liste.filter((d) => this.visible(d, u, roles));
    const choisies = vue === "a-traiter" ? visibles.filter((d) => this.actions(d, u, roles).some((a) => a !== "modifier" && a !== "soumettre" && a !== "annuler")) : visibles;
    if (vue === "a-traiter") {
      // Urgence d'abord, puis ancienneté
      const rang = { CRITIQUE: 0, HAUTE: 1, NORMALE: 2, BASSE: 3 } as const;
      choisies.sort((a, b) => rang[a.urgence] - rang[b.urgence] || a.updatedAt.getTime() - b.updatedAt.getTime());
    }
    return versJson(choisies.map((d) => ({ ...this.resumePour(d, roles), actions: this.actions(d, u, roles) })));
  }

  // ───────────── Transitions (seul endroit où le statut change) ─────────────

  private async transitionner(
    tx: Tx,
    d: DemandeComplete,
    vers: Position,
    action: string,
    u: UtilisateurAuth,
    ip: string | undefined,
    data: Prisma.demandes_besoinUncheckedUpdateManyInput = {},
    audit: { avant?: unknown; apres?: unknown } = {},
  ) {
    const clos = STATUTS_CLOS.includes(vers.statut);
    const r = await tx.demandes_besoin.updateMany({
      where: { id: d.id, version: d.version },
      data: { ...data, statut: vers.statut, etapeCourante: vers.etapeCourante, version: { increment: 1 }, ...(clos ? { clotureeLe: new Date() } : {}) },
    });
    if (r.count !== 1) throw new ConflictException("La demande a été modifiée par quelqu'un d'autre entre-temps. Rechargez la page.");
    await tx.historique_statuts.create({
      data: { demandeId: d.id, de: d.statut, vers: vers.statut, action, acteurId: u.id, acteurNom: u.nom ?? u.email ?? null },
    });
    await this.acces.tracer(tx, { u, action: `demande.${action}`, objet: "demande", objetId: d.id, ip, avant: { statut: d.statut, ...((audit.avant as object) ?? {}) }, apres: { statut: vers.statut, ...((audit.apres as object) ?? {}) } });
  }

  private evenement(d: DemandeComplete, numero?: string | null): DemandeEvenement {
    return {
      id: d.id,
      numero: numero ?? d.numero,
      demandeurId: d.demandeurId,
      demandeurNom: d.demandeurNom,
      beneficiaireId: d.beneficiaireId,
      superieurId: d.superieurId,
      objet: d.lignes.map((l) => l.designation).join(", ") || "besoin",
    };
  }

  private avecRegles<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      if (e instanceof TransitionInterdite) throw new ConflictException(e.message);
      throw e;
    }
  }

  /** Numéro suivant, par année, jamais réattribué (incrément atomique en base) */
  private async numero(tx: Tx, prefixe: "DA" | "BC", chiffres: number): Promise<string> {
    const annee = new Date().getFullYear();
    const cle = `${prefixe}-${annee}`;
    const c = await tx.compteurs.upsert({ where: { cle }, create: { cle, dernier: 1 }, update: { dernier: { increment: 1 } } });
    return `${prefixe}-${annee}-${String(c.dernier).padStart(chiffres, "0")}`;
  }

  // ───────────── Saisie par le demandeur ─────────────

  private async lireSaisie(u: UtilisateurAuth, dto: SaisieDemande) {
    const justification = String(dto.justification ?? "").trim();
    if (justification.length < 10) throw new BadRequestException("Expliquez en quelques mots à quoi servira ce matériel (10 caractères au moins).");
    if (justification.length > 2000) throw new BadRequestException("La justification est trop longue (2 000 caractères au plus).");
    const urgence = (dto.urgence ?? "NORMALE") as (typeof URGENCES)[number];
    if (!URGENCES.includes(urgence)) throw new BadRequestException("Urgence inconnue.");
    const dateSouhaitee = lireDate(dto.dateSouhaitee, "Date souhaitée");
    if (dateSouhaitee && dateSouhaitee < dateDuJour()) throw new BadRequestException("La date souhaitée est déjà passée.");
    const lignes = Array.isArray(dto.lignes) ? dto.lignes : [];
    if (lignes.length === 0) throw new BadRequestException("Ajoutez au moins un article.");
    if (lignes.length > MAX_LIGNES) throw new BadRequestException(`${MAX_LIGNES} articles au plus par demande.`);
    const categories = await this.prisma.categories_article.findMany({ where: { actif: true }, select: { id: true } });
    const ids = new Set(categories.map((c) => c.id));
    const propres = lignes.map((l, i) => {
      const n = i + 1;
      if (!l.categorieId || !ids.has(l.categorieId)) throw new BadRequestException(`Article ${n} : choisissez une catégorie.`);
      const designation = String(l.designation ?? "").trim();
      if (designation.length < 2) throw new BadRequestException(`Article ${n} : précisez ce dont vous avez besoin.`);
      const quantite = Number(l.quantite);
      if (!Number.isInteger(quantite) || quantite < 1 || quantite > 999) throw new BadRequestException(`Article ${n} : quantité entre 1 et 999.`);
      const specifications = String(l.specifications ?? "").trim().slice(0, 1000) || null;
      return { categorieId: l.categorieId, designation: designation.slice(0, 200), quantite, specifications, ordre: i };
    });
    let beneficiaireId = u.id;
    let beneficiaireNom: string | null = null;
    if (dto.beneficiaireId && dto.beneficiaireId !== u.id) {
      const b = await this.acces.fiche(dto.beneficiaireId);
      if (!b) throw new BadRequestException("Bénéficiaire introuvable dans l'annuaire.");
      beneficiaireId = dto.beneficiaireId;
      beneficiaireNom = b.nom;
    }
    return { justification, urgence, dateSouhaitee, lignes: propres, beneficiaireId, beneficiaireNom };
  }

  async creer(u: UtilisateurAuth, dto: SaisieDemande, ip?: string) {
    this.prisma.verifierDisponible();
    const s = await this.lireSaisie(u, dto);
    const fiche = await this.acces.fiche(u.id);
    const nomDemandeur = fiche?.nom ?? u.nom ?? null;
    const d = await this.prisma.$transaction(async (tx) => {
      const cree = await tx.demandes_besoin.create({
        data: {
          demandeurId: u.id,
          demandeurNom: nomDemandeur,
          beneficiaireId: s.beneficiaireId,
          beneficiaireNom: s.beneficiaireId === u.id ? nomDemandeur : s.beneficiaireNom,
          departement: fiche?.departement ?? null,
          justification: s.justification,
          urgence: s.urgence,
          dateSouhaitee: s.dateSouhaitee,
          lignes: { create: s.lignes },
        },
      });
      await tx.historique_statuts.create({ data: { demandeId: cree.id, de: null, vers: "BROUILLON", action: "creer", acteurId: u.id, acteurNom: nomDemandeur } });
      await this.acces.tracer(tx, { u, action: "demande.creer", objet: "demande", objetId: cree.id, ip, apres: { lignes: s.lignes.length } });
      return cree;
    });
    return { id: d.id };
  }

  async modifier(id: string, u: UtilisateurAuth, dto: SaisieDemande, ip?: string) {
    const d = await this.charger(id);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur peut modifier sa demande.");
    if (!estModifiable(d.statut as Statut)) throw new ConflictException("Cette demande ne peut plus être modifiée.");
    const s = await this.lireSaisie(u, dto);
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.demandes_besoin.updateMany({
        where: { id, version: d.version },
        data: {
          justification: s.justification,
          urgence: s.urgence,
          dateSouhaitee: s.dateSouhaitee,
          beneficiaireId: s.beneficiaireId,
          beneficiaireNom: s.beneficiaireId === u.id ? d.demandeurNom : s.beneficiaireNom,
          version: { increment: 1 },
        },
      });
      if (r.count !== 1) throw new ConflictException("La demande a été modifiée entre-temps. Rechargez la page.");
      await tx.lignes_besoin.deleteMany({ where: { demandeId: id } });
      await tx.lignes_besoin.createMany({ data: s.lignes.map((l) => ({ ...l, demandeId: id })) });
      await this.acces.tracer(tx, { u, action: "demande.modifier", objet: "demande", objetId: id, ip, avant: { lignes: d.lignes.length }, apres: { lignes: s.lignes.length } });
    });
    return { id };
  }

  async soumettre(id: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.charger(id);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur peut envoyer sa demande.");
    if (d.lignes.length === 0) throw new BadRequestException("Ajoutez au moins un article avant d'envoyer.");
    const superieur = await this.acces.superieurDe(d.demandeurId);
    if (!superieur) throw new BadRequestException("Aucun N+1 n'est renseigné pour vous dans l'annuaire : la demande ne peut pas partir. Prévenez les ressources humaines.");
    if (superieur.id === d.beneficiaireId) throw new BadRequestException("Votre N+1 est le bénéficiaire de cette demande : il ne peut pas la valider. Demandez à une autre personne de faire la demande pour lui.");
    const circuit = await this.prisma.circuits.findFirst({ where: { code: "DEMANDE_BESOIN", actif: true }, orderBy: { version: "desc" }, include: { etapes: { orderBy: { ordre: "asc" } } } });
    if (!circuit || circuit.etapes.length === 0) throw new ConflictException("Aucun circuit de validation n'est paramétré. Prévenez l'administrateur.");
    const avecCircuit = { ...d, circuit, circuitId: circuit.id } as DemandeComplete;
    // Une demande renvoyée repart sans montant : il sera de nouveau chiffré
    const ctx: ContexteDemande = { rhRequise: d.lignes.some((l) => l.categorie.validationRhRequise), montant: null };
    const vers = this.avecRegles(() => apresSoumission(d.statut as Statut, this.etapes(avecCircuit), ctx));
    const fiche = await this.acces.fiche(u.id);
    let numero = d.numero;
    await this.prisma.$transaction(async (tx) => {
      if (!numero) numero = await this.numero(tx, "DA", 5);
      await tx.chiffrages.updateMany({ where: { demandeId: id, actif: true }, data: { actif: false } });
      await this.transitionner(tx, d, vers, d.statut === "RETOURNEE" ? "resoumettre" : "soumettre", u, ip, {
        numero,
        circuitId: circuit.id,
        superieurId: superieur.id,
        superieurNom: superieur.nom,
        departement: fiche?.departement ?? d.departement,
        montantRetenu: null,
        montantFige: null,
        soumiseLe: new Date(),
      });
    });
    const premiere = etapeParOrdre(this.etapes(avecCircuit), vers.etapeCourante);
    void this.evenements.publier("achats.demande.soumise", { ...this.evenement(d, numero), superieurId: superieur.id }, { role: premiere?.role });
    return { id, numero, statut: vers.statut, prochainActeur: premiere?.role === "N1" ? superieur.nom : premiere ? LIBELLE_ROLE[premiere.role] : null };
  }

  async annuler(id: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.charger(id);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur peut annuler sa demande.");
    const vers = this.avecRegles(() => apresAnnulation(d.statut as Statut));
    await this.prisma.$transaction((tx) => this.transitionner(tx, d, vers, "annuler", u, ip));
    return { id, statut: vers.statut };
  }

  // ───────────── Décisions N+1, RH, DG ─────────────

  private async exigerDecision(d: DemandeComplete, u: UtilisateurAuth, roles: RoleAchats[]) {
    const etape = etapeParOrdre(this.etapes(d), d.etapeCourante);
    const refus = refusDecision(
      { statut: d.statut as Statut, demandeurId: d.demandeurId, beneficiaireId: d.beneficiaireId, superieurId: d.superieurId, acheteurId: this.chiffrageActif(d)?.acheteurId ?? null },
      etape,
      { id: u.id, roles },
    );
    if (refus) throw new ForbiddenException(refus);
    return etape!;
  }

  private async lireMotif(decision: Decision, motif: unknown): Promise<string | null> {
    const min = Number(await this.parametre("achats.motif.longueur_min", 10)) || 10;
    const m = String(motif ?? "").trim();
    if (!motifValide(decision, m, min)) throw new BadRequestException(`Le motif est obligatoire pour renvoyer ou rejeter (${min} caractères au moins).`);
    return m ? m.slice(0, 2000) : null;
  }

  /** Engagements actifs à libérer (rejet ou retour après engagement, révision du chiffrage) */
  private async libererEngagements(tx: Tx, d: DemandeComplete, motif: string) {
    for (const e of d.engagements.filter((x) => x.statut === "ACTIF")) {
      // Requête Prisma (et non SQL brut) : elle vise toujours le schéma de DATABASE_ACHATS_URL
      await tx.lignes_budgetaires.update({ where: { id: e.ligneId }, data: { consomme: { decrement: e.montant } } });
      await tx.engagements.update({ where: { id: e.id }, data: { statut: "LIBERE", libereLe: new Date(), motifLiberation: motif } });
    }
  }

  async decider(id: string, u: UtilisateurAuth, dto: { decision?: string; motif?: string }, ip?: string) {
    const { d, roles } = await this.demandeVisible(id, u);
    const etape = await this.exigerDecision(d, u, roles);
    if (etape.role === "ACHATS" || etape.role === "FINANCE") throw new BadRequestException("Cette étape se traite depuis l'écran dédié.");
    const decision = dto.decision as Decision;
    if (!["VALIDE", "RETOUR", "REJET"].includes(decision)) throw new BadRequestException("Décision inconnue.");
    const motif = await this.lireMotif(decision, dto.motif);
    const pos: Position = { statut: d.statut as Statut, etapeCourante: d.etapeCourante };
    const etapes = this.etapes(d);
    const vers = this.avecRegles(() =>
      decision === "VALIDE" ? apresAccord(pos, etapes, this.contexte(d)) : decision === "RETOUR" ? apresRetour(pos, etapes, etape.role, null) : apresRejet(pos),
    );
    const etapeDb = d.circuit!.etapes.find((e) => e.ordre === etape.ordre)!;
    await this.prisma.$transaction(async (tx) => {
      await tx.validations.create({ data: { demandeId: id, etapeId: etapeDb.id, role: etape.role, valideurId: u.id, valideurNom: u.nom ?? null, decision, motif } });
      if (decision !== "VALIDE") await this.libererEngagements(tx, d, `${decision === "REJET" ? "Rejet" : "Retour"} ${LIBELLE_ROLE[etape.role]} : ${motif}`);
      const libereFige = decision !== "VALIDE" ? { montantFige: null } : {};
      await this.transitionner(tx, d, vers, `${decision.toLowerCase()}.${etape.code.toLowerCase()}`, u, ip, libereFige, { apres: { motif } });
    });
    const ev = this.evenement(d);
    const suivante = etapeParOrdre(etapes, vers.etapeCourante);
    if (decision === "VALIDE") {
      if (vers.statut === "APPROUVEE") void this.evenements.publier("achats.budget.engage", ev, { montant: d.montantFige ?? undefined });
      else void this.evenements.publier("achats.demande.validee", ev, { role: suivante?.role ?? null });
    } else if (decision === "RETOUR") void this.evenements.publier("achats.demande.retournee", ev, { motif: motif ?? undefined, parRole: etape.role });
    else void this.evenements.publier("achats.demande.rejetee", ev, { motif: motif ?? undefined, parRole: etape.role });
    return { id, statut: vers.statut };
  }

  // ───────────── Chiffrage par les Achats ─────────────

  private controlerFichier(f: FichierRecu | undefined, tailleMaxMo: number, libelle: string) {
    if (!f?.buffer?.length) throw new BadRequestException(`${libelle} : aucun fichier reçu.`);
    if (!["application/pdf", "image/jpeg", "image/png"].includes(f.mimetype)) throw new BadRequestException(`${libelle} : formats acceptés PDF, JPG ou PNG.`);
    if (f.size > tailleMaxMo * 1024 * 1024) throw new BadRequestException(`${libelle} : fichier trop volumineux (${tailleMaxMo} Mo au plus).`);
    if (!signatureValide(f.mimetype, f.buffer)) throw new BadRequestException(`${libelle} : le contenu du fichier ne correspond pas à son format.`);
  }

  private piece(f: FichierRecu, demandeId: string, type: "DEVIS" | "BON_LIVRAISON" | "AUTRE", u: UtilisateurAuth, chiffrageId?: string): Prisma.pieces_jointesUncheckedCreateInput {
    return {
      demandeId,
      chiffrageId: chiffrageId ?? null,
      type,
      nomFichier: nomPropre(f.originalname),
      mimeType: f.mimetype,
      tailleOctets: f.size,
      hashSha256: createHash("sha256").update(f.buffer).digest("hex"),
      contenu: new Uint8Array(f.buffer),
      deposeParId: u.id,
      deposeParNom: u.nom ?? null,
    };
  }

  async chiffrer(
    id: string,
    u: UtilisateurAuth,
    dto: { montant?: unknown; fournisseur?: string; commentaire?: string; alternative?: unknown },
    devis: FichierRecu[],
    ip?: string,
  ) {
    const { d, roles } = await this.demandeVisible(id, u);
    const etape = await this.exigerDecision(d, u, roles);
    if (etape.role !== "ACHATS") throw new ConflictException("Cette demande n'attend pas de chiffrage.");
    const montant = lireMontant(dto.montant);
    if (!montant) throw new BadRequestException("Montant TTC : saisissez un montant entier en FCFA.");
    const fournisseur = String(dto.fournisseur ?? "").trim();
    if (fournisseur.length < 2) throw new BadRequestException("Indiquez le fournisseur retenu.");
    const nbMin = Number(await this.parametre("achats.devis.nombre_min", 1)) || 0;
    const tailleMax = Number(await this.parametre("documents.taille_max_mo", 10)) || 10;
    if (devis.length < nbMin) throw new BadRequestException(nbMin === 1 ? "Joignez le devis retenu." : `Joignez au moins ${nbMin} devis.`);
    devis.forEach((f, i) => this.controlerFichier(f, tailleMax, devis.length > 1 ? `Devis ${i + 1}` : "Devis"));
    const alternative = dto.alternative === true || dto.alternative === "true";
    const commentaire = String(dto.commentaire ?? "").trim().slice(0, 2000) || null;
    if (alternative && !commentaire) throw new BadRequestException("Expliquez l'alternative proposée au demandeur.");
    const ctx = { ...this.contexte(d), montant };
    const pos: Position = { statut: d.statut as Statut, etapeCourante: d.etapeCourante };
    const vers = this.avecRegles(() => apresAccord(pos, this.etapes(d), ctx));
    const etapeDb = d.circuit!.etapes.find((e) => e.ordre === etape.ordre)!;
    await this.prisma.$transaction(async (tx) => {
      await tx.chiffrages.updateMany({ where: { demandeId: id, actif: true }, data: { actif: false } });
      const c = await tx.chiffrages.create({
        data: { demandeId: id, montantTtc: montant, fournisseurRetenu: fournisseur.slice(0, 200), acheteurId: u.id, acheteurNom: u.nom ?? null, commentaire, alternativeProposee: alternative },
      });
      for (const f of devis) await tx.pieces_jointes.create({ data: this.piece(f, id, "DEVIS", u, c.id) });
      await tx.validations.create({ data: { demandeId: id, etapeId: etapeDb.id, role: "ACHATS", valideurId: u.id, valideurNom: u.nom ?? null, decision: "VALIDE" } });
      await this.transitionner(tx, d, vers, "chiffrer", u, ip, { montantRetenu: montant }, { apres: { montant, fournisseur, alternative, devis: devis.length } });
    });
    const suivante = etapeParOrdre(this.etapes(d), vers.etapeCourante);
    void this.evenements.publier("achats.demande.validee", this.evenement(d), { role: suivante?.role ?? null });
    return { id, statut: vers.statut };
  }

  // ───────────── Finance : budget ─────────────

  async lignesBudgetaires(u: UtilisateurAuth, exercice?: number) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    if (!roles.some((r) => ["FINANCE", "AUDITEUR", "ADMIN_ACHATS"].includes(r))) throw new ForbiddenException("Réservé à la Finance.");
    const an = exercice ?? new Date().getFullYear();
    const lignes = await this.prisma.lignes_budgetaires.findMany({ where: { exercice: an }, orderBy: [{ actif: "desc" }, { code: "asc" }] });
    return versJson(lignes.map((l) => ({ ...l, disponible: l.dotation - l.consomme })));
  }

  async enregistrerLigne(u: UtilisateurAuth, dto: { id?: string; code?: string; libelle?: string; exercice?: unknown; departement?: string; dotation?: unknown; actif?: boolean }, ip?: string) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    if (!roles.includes("FINANCE") && !roles.includes("ADMIN_ACHATS")) throw new ForbiddenException("Réservé à la Finance.");
    const code = String(dto.code ?? "").trim().toUpperCase();
    const libelle = String(dto.libelle ?? "").trim();
    const exercice = Number(dto.exercice ?? new Date().getFullYear());
    const dotation = lireMontant(dto.dotation);
    if (!/^[A-Z0-9._-]{2,30}$/.test(code)) throw new BadRequestException("Code : 2 à 30 caractères (lettres, chiffres, . _ -).");
    if (libelle.length < 3) throw new BadRequestException("Libellé : 3 caractères au moins.");
    if (!Number.isInteger(exercice) || exercice < 2000 || exercice > 2100) throw new BadRequestException("Exercice invalide.");
    if (!dotation) throw new BadRequestException("Dotation : montant entier en FCFA.");
    const data = { code, libelle: libelle.slice(0, 200), exercice, departement: String(dto.departement ?? "").trim() || null, dotation, actif: dto.actif !== false };
    try {
      return versJson(
        await this.prisma.$transaction(async (tx) => {
          if (dto.id) {
            const avant = await tx.lignes_budgetaires.findUnique({ where: { id: dto.id } });
            if (!avant) throw new NotFoundException("Ligne budgétaire introuvable.");
            if (dotation < avant.consomme) throw new BadRequestException(`La dotation ne peut pas être inférieure au montant déjà engagé (${formatFcfa(avant.consomme)}).`);
            const l = await tx.lignes_budgetaires.update({ where: { id: dto.id }, data });
            await this.acces.tracer(tx, { u, action: "budget.ligne.modifier", objet: "ligne_budgetaire", objetId: l.id, ip, avant, apres: l });
            return l;
          }
          const l = await tx.lignes_budgetaires.create({ data });
          await this.acces.tracer(tx, { u, action: "budget.ligne.creer", objet: "ligne_budgetaire", objetId: l.id, ip, apres: l });
          return l;
        }),
      );
    } catch (e) {
      if (e && typeof e === "object" && "code" in e && (e as { code: string }).code === "P2002") throw new ConflictException(`La ligne ${code} existe déjà pour ${exercice}.`);
      throw e;
    }
  }

  async deciderFinance(id: string, u: UtilisateurAuth, dto: { decision?: string; motif?: string; cibleRetour?: string; ligneId?: string }, ip?: string) {
    const { d, roles } = await this.demandeVisible(id, u);
    const etape = await this.exigerDecision(d, u, roles);
    if (etape.role !== "FINANCE") throw new ConflictException("Cette demande n'attend pas la validation de la Finance.");
    const decision = dto.decision as Decision;
    if (!["VALIDE", "RETOUR", "REJET"].includes(decision)) throw new BadRequestException("Décision inconnue.");
    const motif = await this.lireMotif(decision, dto.motif);
    const chiffrage = this.chiffrageActif(d);
    const pos: Position = { statut: d.statut as Statut, etapeCourante: d.etapeCourante };
    const etapes = this.etapes(d);
    const etapeDb = d.circuit!.etapes.find((e) => e.ordre === etape.ordre)!;

    if (decision === "VALIDE") {
      if (!chiffrage) throw new ConflictException("Aucun chiffrage actif : la demande doit d'abord être chiffrée.");
      if (!dto.ligneId) throw new BadRequestException("Choisissez la ligne budgétaire d'imputation.");
      const ligne = await this.prisma.lignes_budgetaires.findUnique({ where: { id: dto.ligneId } });
      if (!ligne || !ligne.actif) throw new BadRequestException("Ligne budgétaire introuvable ou inactive.");
      const montant = chiffrage.montantTtc;
      const vers = this.avecRegles(() => apresAccord(pos, etapes, { ...this.contexte(d), montant }));
      await this.prisma.$transaction(async (tx) => {
        // Engagement atomique sans SQL brut (le SQL brut ignorait le schéma « achats ») :
        // on relit la ligne, on contrôle le solde, puis l'update ne passe que si personne
        // n'a modifié la consommation entre-temps (verrou optimiste).
        const l = await tx.lignes_budgetaires.findUnique({ where: { id: ligne.id } });
        if (!l || !l.actif) throw new BadRequestException("Ligne budgétaire introuvable ou inactive.");
        if (l.consomme + montant > l.dotation) {
          throw new ConflictException(`Budget insuffisant sur « ${ligne.libelle} » : disponible ${formatFcfa(l.dotation - l.consomme)}, demandé ${formatFcfa(montant)}.`);
        }
        const n = await tx.lignes_budgetaires.updateMany({
          where: { id: ligne.id, actif: true, consomme: l.consomme },
          data: { consomme: { increment: montant } },
        });
        if (n.count !== 1) throw new ConflictException("La ligne budgétaire vient d'être modifiée par quelqu'un d'autre. Réessayez.");
        await tx.engagements.create({ data: { demandeId: id, ligneId: ligne.id, montant, financeId: u.id, financeNom: u.nom ?? null } });
        await tx.validations.create({ data: { demandeId: id, etapeId: etapeDb.id, role: "FINANCE", valideurId: u.id, valideurNom: u.nom ?? null, decision: "VALIDE" } });
        await this.transitionner(tx, d, vers, "engager", u, ip, { montantFige: montant }, { apres: { montant, ligne: ligne.code } });
      });
      const ev = this.evenement(d);
      if (vers.statut === "APPROUVEE") void this.evenements.publier("achats.budget.engage", ev, { montant });
      else void this.evenements.publier("achats.budget.engage", ev, { role: etapeParOrdre(etapes, vers.etapeCourante)?.role ?? null });
      return { id, statut: vers.statut };
    }

    const cible = decision === "RETOUR" ? ((dto.cibleRetour ?? null) as CibleRetour | null) : null;
    const vers = this.avecRegles(() => (decision === "RETOUR" ? apresRetour(pos, etapes, "FINANCE", cible) : apresRejet(pos)));
    await this.prisma.$transaction(async (tx) => {
      await tx.validations.create({ data: { demandeId: id, etapeId: etapeDb.id, role: "FINANCE", valideurId: u.id, valideurNom: u.nom ?? null, decision, cibleRetour: cible, motif } });
      await this.transitionner(tx, d, vers, decision === "RETOUR" ? `retour.finance.${(cible ?? "").toLowerCase()}` : "rejet.finance", u, ip, {}, { apres: { motif, cible } });
    });
    const ev = this.evenement(d);
    if (decision === "RETOUR") void this.evenements.publier("achats.demande.retournee", ev, { motif: motif ?? undefined, role: cible === "ACHATS" ? "ACHATS" : null, parRole: "FINANCE" });
    else void this.evenements.publier("achats.demande.rejetee", ev, { motif: motif ?? undefined, parRole: "FINANCE" });
    return { id, statut: vers.statut };
  }

  // ───────────── Achats : commande, réception, remise ─────────────

  private async exigerAchats(id: string, u: UtilisateurAuth, action: string) {
    const { d, roles } = await this.demandeVisible(id, u);
    if (!this.actions(d, u, roles).includes(action)) {
      if (!roles.includes("ACHATS")) throw new ForbiddenException("Réservé au service Achats.");
      if (d.demandeurId === u.id || d.beneficiaireId === u.id) throw new ForbiddenException("Vous ne pouvez pas traiter votre propre demande.");
      throw new ConflictException("Cette action n'est pas possible à l'étape actuelle de la demande.");
    }
    return d;
  }

  async revoirChiffrage(id: string, u: UtilisateurAuth, dto: { motif?: string }, ip?: string) {
    const d = await this.exigerAchats(id, u, "revoirChiffrage");
    const motif = await this.lireMotif("RETOUR", dto.motif);
    const vers = this.avecRegles(() => apresRevisionChiffrage({ statut: d.statut as Statut, etapeCourante: d.etapeCourante }, this.etapes(d)));
    await this.prisma.$transaction(async (tx) => {
      await this.libererEngagements(tx, d, `Chiffrage revu par les Achats : ${motif}`);
      await this.transitionner(tx, d, vers, "revoir-chiffrage", u, ip, { montantFige: null }, { apres: { motif } });
    });
    return { id, statut: vers.statut };
  }

  async emettreBonCommande(id: string, u: UtilisateurAuth, dto: { montant?: unknown }, ip?: string) {
    const d = await this.exigerAchats(id, u, "emettreBc");
    const chiffrage = this.chiffrageActif(d);
    if (!chiffrage || d.montantFige === null) throw new ConflictException("Le budget doit être validé avant la commande.");
    const montant = dto.montant === undefined || dto.montant === null || dto.montant === "" ? d.montantFige : lireMontant(dto.montant);
    if (!montant) throw new BadRequestException("Montant du bon de commande invalide.");
    const tolerance = Number(await this.parametre("achats.bc.tolerance_pct", 0)) || 0;
    if (!dansTolerance(montant, d.montantFige, tolerance)) {
      throw new ConflictException(
        `Le bon de commande (${formatFcfa(montant)}) dépasse le montant validé par la Finance (${formatFcfa(d.montantFige)})${tolerance ? ` au-delà de la tolérance de ${tolerance} %` : ""}. Revoyez le chiffrage : la Finance validera le nouveau montant.`,
      );
    }
    const vers = this.avecRegles(() => apresBonCommande({ statut: d.statut as Statut, etapeCourante: d.etapeCourante }));
    let numeroBc = "";
    await this.prisma.$transaction(async (tx) => {
      numeroBc = await this.numero(tx, "BC", 4);
      await tx.bons_commande.create({ data: { numero: numeroBc, demandeId: id, chiffrageId: chiffrage.id, montant, fournisseur: chiffrage.fournisseurRetenu, emisParId: u.id, emisParNom: u.nom ?? null } });
      await this.transitionner(tx, d, vers, "emettre-bc", u, ip, {}, { apres: { numero: numeroBc, montant } });
    });
    void this.evenements.publier("achats.commande.emise", this.evenement(d), { numeroBc });
    return { id, statut: vers.statut, numero: numeroBc };
  }

  async receptionner(id: string, u: UtilisateurAuth, dto: { dateReception?: string; conformite?: string; commentaire?: string }, bl: FichierRecu | undefined, ip?: string) {
    const d = await this.exigerAchats(id, u, "receptionner");
    const bc = d.bonsCommande[d.bonsCommande.length - 1];
    if (!bc) throw new ConflictException("Aucun bon de commande émis.");
    const conformite = dto.conformite as (typeof CONFORMITES)[number];
    if (!CONFORMITES.includes(conformite)) throw new BadRequestException("Indiquez si la livraison est conforme.");
    const commentaire = String(dto.commentaire ?? "").trim().slice(0, 2000) || null;
    if (conformite !== "CONFORME" && !commentaire) throw new BadRequestException("Décrivez ce qui ne va pas dans la livraison.");
    const dateReception = lireDate(dto.dateReception, "Date de réception") ?? dateDuJour();
    if (dateReception > dateDuJour()) throw new BadRequestException("La date de réception ne peut pas être dans le futur.");
    const tailleMax = Number(await this.parametre("documents.taille_max_mo", 10)) || 10;
    this.controlerFichier(bl, tailleMax, "Bon de livraison");
    const pos: Position = { statut: d.statut as Statut, etapeCourante: d.etapeCourante };
    const vers = this.avecRegles(() => apresReception(pos, conformite === "CONFORME"));
    await this.prisma.$transaction(async (tx) => {
      await tx.receptions.create({ data: { bonCommandeId: bc.id, dateReception, conformite, commentaire, receptionneParId: u.id, receptionneParNom: u.nom ?? null } });
      await tx.pieces_jointes.create({ data: this.piece(bl!, id, "BON_LIVRAISON", u) });
      if (vers.statut !== d.statut) await this.transitionner(tx, d, vers, "receptionner", u, ip, {}, { apres: { conformite } });
      else await this.acces.tracer(tx, { u, action: "demande.reception.non-conforme", objet: "demande", objetId: id, ip, apres: { conformite, commentaire } });
    });
    if (vers.statut === "RECEPTIONNEE") void this.evenements.publier("achats.reception.enregistree", this.evenement(d));
    return { id, statut: vers.statut };
  }

  async remettre(id: string, u: UtilisateurAuth, dto: { dateRemise?: string }, ip?: string) {
    const d = await this.exigerAchats(id, u, "remettre");
    const dateRemise = lireDate(dto.dateRemise, "Date de remise") ?? dateDuJour();
    if (dateRemise > dateDuJour()) throw new BadRequestException("La date de remise ne peut pas être dans le futur.");
    const bc = d.bonsCommande[d.bonsCommande.length - 1];
    const reception = bc?.receptions.find((r) => r.conformite === "CONFORME");
    const vers = this.avecRegles(() => apresRemise({ statut: d.statut as Statut, etapeCourante: d.etapeCourante }));
    await this.prisma.$transaction(async (tx) => {
      await tx.remises.create({ data: { demandeId: id, receptionId: reception?.id ?? null, beneficiaireId: d.beneficiaireId, beneficiaireNom: d.beneficiaireNom, dateRemise, remisParId: u.id, remisParNom: u.nom ?? null } });
      await this.transitionner(tx, d, vers, "remettre", u, ip);
    });
    void this.evenements.publier("achats.demande.livree", this.evenement(d));
    return { id, statut: vers.statut };
  }

  async lireFichier(fichierId: string, u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    const f = await this.prisma.pieces_jointes.findUnique({ where: { id: fichierId } });
    if (!f) throw new NotFoundException("Document introuvable.");
    const { d, roles } = await this.demandeVisible(f.demandeId, u);
    const prive = roles.some((r) => ["ACHATS", "FINANCE", "AUDITEUR", "ADMIN_ACHATS", "DG"].includes(r));
    if (f.type === "DEVIS" && !prive && !["APPROUVEE", "COMMANDEE", "RECEPTIONNEE", "LIVREE"].includes(d.statut)) throw new NotFoundException("Document introuvable.");
    return f;
  }

  // ───────────── Administration ─────────────

  private async exigerAdmin(u: UtilisateurAuth, lecture = false) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    if (!roles.includes("ADMIN_ACHATS") && !(lecture && roles.includes("AUDITEUR"))) throw new ForbiddenException("Réservé à l'administration de l'application.");
    return roles;
  }

  async listerHabilitations(u: UtilisateurAuth) {
    await this.exigerAdmin(u, true);
    return this.prisma.habilitations.findMany({ where: { actif: true }, orderBy: [{ role: "asc" }, { userNom: "asc" }] });
  }

  async ajouterHabilitation(u: UtilisateurAuth, dto: { userId?: string; role?: string }, ip?: string) {
    await this.exigerAdmin(u);
    const role = dto.role as RoleAchats;
    if (!ROLES_ACHATS.includes(role) || role === "DG") throw new BadRequestException("Rôle inconnu.");
    if (!dto.userId) throw new BadRequestException("Choisissez une personne dans l'annuaire.");
    const fiche = await this.acces.fiche(dto.userId);
    if (!fiche) throw new BadRequestException("Personne introuvable dans l'annuaire.");
    return this.prisma.$transaction(async (tx) => {
      const h = await tx.habilitations.upsert({
        where: { userId_role: { userId: dto.userId!, role } },
        create: { userId: dto.userId!, userNom: fiche.nom, role, creeParId: u.id },
        update: { actif: true, userNom: fiche.nom, creeParId: u.id },
      });
      await this.acces.tracer(tx, { u, action: "habilitation.ajouter", objet: "habilitation", objetId: h.id, ip, apres: { userId: h.userId, nom: h.userNom, role } });
      return h;
    });
  }

  async retirerHabilitation(u: UtilisateurAuth, id: string, ip?: string) {
    await this.exigerAdmin(u);
    const h = await this.prisma.habilitations.findUnique({ where: { id } });
    if (!h) throw new NotFoundException("Habilitation introuvable.");
    await this.prisma.$transaction(async (tx) => {
      await tx.habilitations.update({ where: { id }, data: { actif: false } });
      await this.acces.tracer(tx, { u, action: "habilitation.retirer", objet: "habilitation", objetId: id, ip, avant: { userId: h.userId, nom: h.userNom, role: h.role } });
    });
    return { id };
  }

  async reglages(u: UtilisateurAuth) {
    await this.exigerAdmin(u, true);
    const [categories, parametres, circuit] = await Promise.all([
      this.prisma.categories_article.findMany({ orderBy: [{ ordre: "asc" }, { libelle: "asc" }] }),
      this.prisma.parametres.findMany({ orderBy: { cle: "asc" } }),
      this.prisma.circuits.findFirst({ where: { code: "DEMANDE_BESOIN", actif: true }, orderBy: { version: "desc" }, include: { etapes: { orderBy: { ordre: "asc" } } } }),
    ]);
    return versJson({ categories, parametres, circuit });
  }

  async modifierCategorie(u: UtilisateurAuth, id: string, dto: { validationRhRequise?: boolean; actif?: boolean; libelle?: string }, ip?: string) {
    await this.exigerAdmin(u);
    const avant = await this.prisma.categories_article.findUnique({ where: { id } });
    if (!avant) throw new NotFoundException("Catégorie introuvable.");
    const data: Prisma.categories_articleUpdateInput = {};
    if (typeof dto.validationRhRequise === "boolean") data.validationRhRequise = dto.validationRhRequise;
    if (typeof dto.actif === "boolean") data.actif = dto.actif;
    if (typeof dto.libelle === "string" && dto.libelle.trim().length >= 2) data.libelle = dto.libelle.trim().slice(0, 120);
    return this.prisma.$transaction(async (tx) => {
      const c = await tx.categories_article.update({ where: { id }, data });
      await this.acces.tracer(tx, { u, action: "categorie.modifier", objet: "categorie", objetId: id, ip, avant, apres: c });
      return c;
    });
  }

  async creerCategorie(u: UtilisateurAuth, dto: { code?: string; libelle?: string; validationRhRequise?: boolean }, ip?: string) {
    await this.exigerAdmin(u);
    const code = String(dto.code ?? "").trim().toUpperCase().replace(/\s+/g, "_");
    const libelle = String(dto.libelle ?? "").trim();
    if (!/^[A-Z0-9_]{2,30}$/.test(code)) throw new BadRequestException("Code : 2 à 30 lettres, chiffres ou _.");
    if (libelle.length < 2) throw new BadRequestException("Libellé obligatoire.");
    try {
      return await this.prisma.$transaction(async (tx) => {
        const n = await tx.categories_article.count();
        const c = await tx.categories_article.create({ data: { code, libelle: libelle.slice(0, 120), validationRhRequise: dto.validationRhRequise !== false, ordre: n + 1 } });
        await this.acces.tracer(tx, { u, action: "categorie.creer", objet: "categorie", objetId: c.id, ip, apres: c });
        return c;
      });
    } catch (e) {
      if (e && typeof e === "object" && "code" in e && (e as { code: string }).code === "P2002") throw new ConflictException(`La catégorie ${code} existe déjà.`);
      throw e;
    }
  }

  async journal(u: UtilisateurAuth, limite = 300) {
    await this.exigerAdmin(u, true);
    return versJson(await this.prisma.journal_audit.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(Math.max(limite, 1), 1000) }));
  }
}

