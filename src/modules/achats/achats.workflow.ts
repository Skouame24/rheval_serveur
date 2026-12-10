// ============================================================
// modules/achats/achats.workflow.ts — moteur d'états (fonctions pures)
// Toutes les transitions d'une demande de besoin passent par ici ;
// le service ne fait qu'appliquer le résultat en base.
// Référence : note technique § 4 et § 5, docs/DECISIONS.md.
// ============================================================

export const STATUTS = [
  "BROUILLON",
  "SOUMISE",
  "EN_VALIDATION_N1",
  "EN_VALIDATION_RH",
  "EN_CHIFFRAGE",
  "EN_VALIDATION_FINANCE",
  "EN_VALIDATION_DG",
  "APPROUVEE",
  "COMMANDEE",
  "RECEPTIONNEE",
  "LIVREE",
  "RETOURNEE",
  "REJETEE",
  "ANNULEE",
  "EXPIREE",
] as const;
export type Statut = (typeof STATUTS)[number];

export type RoleEtape = "N1" | "RH" | "ACHATS" | "FINANCE" | "DG";
export type Decision = "VALIDE" | "RETOUR" | "REJET";
export type CibleRetour = "DEMANDEUR" | "ACHATS";

export const LIBELLE_ROLE: Record<RoleEtape, string> = {
  N1: "N+1",
  RH: "Ressources humaines",
  ACHATS: "Service Achats",
  FINANCE: "Finance",
  DG: "Direction générale",
};

/** Étape du circuit telle que la demande l'a figée à sa soumission */
export interface EtapeFigee {
  ordre: number;
  code: string;
  role: RoleEtape;
  statut: Statut;
  conditionRh: boolean;
  /** Étape à seuil : null = jamais déclenchée */
  seuilMin: bigint | null;
}

/** Ce qui rend une étape requise ou non pour une demande donnée */
export interface ContexteDemande {
  /** Au moins une ligne a une catégorie qui exige la validation RH */
  rhRequise: boolean;
  /** Montant retenu (connu après le chiffrage) */
  montant: bigint | null;
}

export interface Position {
  statut: Statut;
  /** Ordre de l'étape en cours, null hors validation */
  etapeCourante: number | null;
}

/** Statuts où une étape du circuit attend une décision */
export const STATUTS_EN_COURS: Statut[] = ["EN_VALIDATION_N1", "EN_VALIDATION_RH", "EN_CHIFFRAGE", "EN_VALIDATION_FINANCE", "EN_VALIDATION_DG"];
/** Statuts finaux : plus aucune action */
export const STATUTS_CLOS: Statut[] = ["LIVREE", "REJETEE", "ANNULEE", "EXPIREE"];

export class TransitionInterdite extends Error {}

/** Une étape s'applique-t-elle à cette demande ? (RH par catégorie, DG par seuil) */
export function etapeApplicable(e: EtapeFigee, ctx: ContexteDemande): boolean {
  if (e.conditionRh && !ctx.rhRequise) return false;
  if (e.role === "DG") return e.seuilMin !== null && ctx.montant !== null && ctx.montant >= e.seuilMin;
  return true;
}

/** Première étape applicable strictement après `apres` (null = depuis le début) */
export function etapeSuivante(etapes: EtapeFigee[], apres: number | null, ctx: ContexteDemande): EtapeFigee | null {
  return (
    [...etapes]
      .sort((a, b) => a.ordre - b.ordre)
      .find((e) => (apres === null || e.ordre > apres) && etapeApplicable(e, ctx)) ?? null
  );
}

export function etapeParOrdre(etapes: EtapeFigee[], ordre: number | null): EtapeFigee | null {
  return ordre === null ? null : etapes.find((e) => e.ordre === ordre) ?? null;
}

/** Statut d'une étape vu par le suivi : faite, en cours, à venir, non requise */
export function etatEtape(e: EtapeFigee, pos: Position, etapes: EtapeFigee[], ctx: ContexteDemande): "FAITE" | "EN_COURS" | "A_VENIR" | "NON_REQUISE" {
  if (!etapeApplicable(e, ctx)) {
    // Le DG n'est connu qu'une fois le montant chiffré : avant, il reste « à venir » s'il a un seuil
    if (e.role === "DG" && e.seuilMin !== null && ctx.montant === null) return "A_VENIR";
    return "NON_REQUISE";
  }
  if (pos.etapeCourante === e.ordre && STATUTS_EN_COURS.includes(pos.statut)) return "EN_COURS";
  if (["APPROUVEE", "COMMANDEE", "RECEPTIONNEE", "LIVREE"].includes(pos.statut)) return "FAITE";
  if (pos.etapeCourante !== null && e.ordre < pos.etapeCourante) return "FAITE";
  return "A_VENIR";
}

function exiger(condition: boolean, message: string): void {
  if (!condition) throw new TransitionInterdite(message);
}

/** Soumission (première fois ou après correction) : la demande repart toujours de la première étape */
export function apresSoumission(statut: Statut, etapes: EtapeFigee[], ctx: ContexteDemande): Position {
  exiger(statut === "BROUILLON" || statut === "RETOURNEE", "Seule une demande en brouillon ou à corriger peut être envoyée.");
  const premiere = etapeSuivante(etapes, null, ctx);
  exiger(premiere !== null, "Le circuit de validation est vide.");
  return { statut: premiere!.statut, etapeCourante: premiere!.ordre };
}

/** Accord à l'étape en cours (N+1, RH, chiffrage saisi, budget engagé, DG) */
export function apresAccord(pos: Position, etapes: EtapeFigee[], ctx: ContexteDemande): Position {
  exiger(STATUTS_EN_COURS.includes(pos.statut), "Cette demande n'attend aucune validation.");
  const suivante = etapeSuivante(etapes, pos.etapeCourante, ctx);
  return suivante ? { statut: suivante.statut, etapeCourante: suivante.ordre } : { statut: "APPROUVEE", etapeCourante: null };
}

/**
 * Retour pour correction. N+1, RH et DG renvoient au demandeur.
 * La Finance choisit : « prix » → Achats (nouveau chiffrage), « besoin » → demandeur.
 */
export function apresRetour(pos: Position, etapes: EtapeFigee[], role: RoleEtape, cible: CibleRetour | null): Position {
  exiger(STATUTS_EN_COURS.includes(pos.statut) && pos.statut !== "EN_CHIFFRAGE", "Cette demande ne peut pas être renvoyée à cette étape.");
  if (role === "FINANCE") {
    exiger(cible === "ACHATS" || cible === "DEMANDEUR", "Indiquez si le retour porte sur le prix (Achats) ou sur le besoin (demandeur).");
    if (cible === "ACHATS") {
      const chiffrage = etapes.find((e) => e.role === "ACHATS");
      exiger(!!chiffrage, "Le circuit n'a pas d'étape de chiffrage.");
      return { statut: chiffrage!.statut, etapeCourante: chiffrage!.ordre };
    }
  }
  return { statut: "RETOURNEE", etapeCourante: null };
}

export function apresRejet(pos: Position): Position {
  exiger(STATUTS_EN_COURS.includes(pos.statut) && pos.statut !== "EN_CHIFFRAGE", "Cette demande ne peut pas être rejetée à cette étape.");
  return { statut: "REJETEE", etapeCourante: null };
}

/** Les Achats revoient le chiffrage d'une demande approuvée (prix changé avant commande) */
export function apresRevisionChiffrage(pos: Position, etapes: EtapeFigee[]): Position {
  exiger(pos.statut === "APPROUVEE", "Le chiffrage ne peut être revu qu'avant l'émission du bon de commande.");
  const chiffrage = etapes.find((e) => e.role === "ACHATS");
  exiger(!!chiffrage, "Le circuit n'a pas d'étape de chiffrage.");
  return { statut: chiffrage!.statut, etapeCourante: chiffrage!.ordre };
}

export function apresBonCommande(pos: Position): Position {
  exiger(pos.statut === "APPROUVEE", "Le bon de commande ne peut être émis que sur une demande au budget validé.");
  return { statut: "COMMANDEE", etapeCourante: null };
}

/** Réception : seule une livraison conforme fait avancer ; sinon on attend une nouvelle livraison */
export function apresReception(pos: Position, conforme: boolean): Position {
  exiger(pos.statut === "COMMANDEE", "Seule une demande commandée peut être réceptionnée.");
  return conforme ? { statut: "RECEPTIONNEE", etapeCourante: null } : pos;
}

export function apresRemise(pos: Position): Position {
  exiger(pos.statut === "RECEPTIONNEE", "Le matériel doit être réceptionné avant d'être remis.");
  return { statut: "LIVREE", etapeCourante: null };
}

/** Annulation par le demandeur : seulement avant tout traitement (brouillon) ou pendant une correction */
export function apresAnnulation(statut: Statut): Position {
  exiger(estAnnulable(statut), "Cette demande ne peut plus être annulée.");
  return { statut: "ANNULEE", etapeCourante: null };
}

export function estModifiable(statut: Statut): boolean {
  return statut === "BROUILLON" || statut === "RETOURNEE";
}

export function estAnnulable(statut: Statut): boolean {
  return statut === "BROUILLON" || statut === "RETOURNEE";
}

/** Contrôle du motif : obligatoire pour un retour ou un rejet */
export function motifValide(decision: Decision, motif: string | null | undefined, longueurMin: number): boolean {
  if (decision === "VALIDE") return true;
  return (motif ?? "").trim().length >= longueurMin;
}

/**
 * Qui peut décider à l'étape en cours. Renvoie la raison du refus, ou null si la personne peut agir.
 * Séparation des tâches : jamais le demandeur ni le bénéficiaire ; à la Finance, jamais l'acheteur
 * qui a saisi le chiffrage.
 */
export function refusDecision(
  d: { statut: Statut; demandeurId: string; beneficiaireId: string; superieurId: string | null; acheteurId: string | null },
  etape: EtapeFigee | null,
  u: { id: string; roles: string[] },
): string | null {
  if (!STATUTS_EN_COURS.includes(d.statut) || !etape) return "Cette demande n'attend aucune décision.";
  if (u.id === d.demandeurId) return "Vous ne pouvez pas traiter votre propre demande.";
  if (u.id === d.beneficiaireId) return "Vous ne pouvez pas traiter une demande dont vous êtes le bénéficiaire.";
  if (etape.role === "N1") return u.id === d.superieurId ? null : "Seul le N+1 du demandeur peut valider cette étape.";
  if (!u.roles.includes(etape.role)) return `Cette étape est réservée : ${LIBELLE_ROLE[etape.role]}.`;
  if (etape.role === "FINANCE" && d.acheteurId === u.id) return "Vous avez saisi le chiffrage de cette demande : un autre membre de la Finance doit valider le budget.";
  return null;
}

/** Montant dans la tolérance du montant figé par la Finance ? (tolérance en %) */
export function dansTolerance(montant: bigint, fige: bigint, tolerancePct: number): boolean {
  // Calcul en entiers : montant × 100 ≤ figé × (100 + tolérance)
  const tol = BigInt(Math.max(0, Math.round(tolerancePct * 100)));
  return montant * 10000n <= fige * (10000n + tol);
}

/** Montant saisi : entier FCFA strictement positif, espaces et points tolérés comme séparateurs */
export function lireMontant(v: unknown): bigint | null {
  const s = String(v ?? "").replace(/[\s.  ]/g, "");
  if (!/^\d{1,15}$/.test(s)) return null;
  const n = BigInt(s);
  return n > 0n ? n : null;
}
