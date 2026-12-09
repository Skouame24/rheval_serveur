// ============================================================
// modules/caisse/caisse.workflow.ts
// Règles du circuit des pièces de caisse, sans base de données :
// tout ce qui décide « quelle étape ensuite ? » est ici, et testé.
//
//  Avance  : Supérieur → Trésorerie → DFC → DG ; tout refus → demandeur
//  Dépense : Supérieur → Trésorerie → DFC → DG ; refus → étape précédente
//            (refus à la 1re étape → demandeur : hypothèse en attente DFC)
//  Puis    : pièce éditée → fonds décaissés (hors GED) → bon archivé → comptabilisée
// ============================================================

/** AVANCE : fonds avant la dépense ; DEPENSE : dépense justifiée payée par la caisse ;
 *  REMBOURSEMENT : dépense professionnelle déjà payée par le salarié, remboursée par la caisse */
export type TypeDemandeCaisse = "AVANCE" | "DEPENSE" | "REMBOURSEMENT";
export const TYPES_DEMANDE: TypeDemandeCaisse[] = ["AVANCE", "DEPENSE", "REMBOURSEMENT"];

export const LIBELLE_TYPE_DEMANDE: Record<string, string> = {
  AVANCE: "Avance de caisse",
  DEPENSE: "Dépense de caisse",
  REMBOURSEMENT: "Remboursement de frais",
};
export type RoleEtape = "SUPERIEUR" | "TRESORIER" | "DFC" | "DG";
export type RoleAval = "CAISSIER" | "COMPTABLE";
export type RegleRefus = "RETOUR_DEMANDEUR" | "RETOUR_ETAPE_PRECEDENTE";

export const ROLES_FINANCE = ["TRESORIER", "DFC", "DG", "CAISSIER", "COMPTABLE", "ADMIN_CAISSE", "AUDITEUR"] as const;
export type RoleFinance = (typeof ROLES_FINANCE)[number];

export const STATUTS = {
  BROUILLON: "BROUILLON",
  EN_VALIDATION_SUPERIEUR: "EN_VALIDATION_SUPERIEUR",
  EN_VALIDATION_TRESORERIE: "EN_VALIDATION_TRESORERIE",
  EN_VALIDATION_DFC: "EN_VALIDATION_DFC",
  EN_VALIDATION_DG: "EN_VALIDATION_DG",
  RETOURNEE: "RETOURNEE",
  APPROUVEE: "APPROUVEE",
  PIECE_EDITEE: "PIECE_EDITEE",
  FONDS_DECAISSES: "FONDS_DECAISSES",
  BON_ARCHIVE: "BON_ARCHIVE",
  COMPTABILISEE: "COMPTABILISEE",
  ANNULEE: "ANNULEE",
} as const;
export type StatutCaisse = (typeof STATUTS)[keyof typeof STATUTS];

export const STATUT_DE_ROLE: Record<RoleEtape, StatutCaisse> = {
  SUPERIEUR: STATUTS.EN_VALIDATION_SUPERIEUR,
  TRESORIER: STATUTS.EN_VALIDATION_TRESORERIE,
  DFC: STATUTS.EN_VALIDATION_DFC,
  DG: STATUTS.EN_VALIDATION_DG,
};

export const LIBELLE_ROLE: Record<string, string> = {
  SUPERIEUR: "Supérieur hiérarchique",
  TRESORIER: "Trésorerie",
  DFC: "Direction Financière et Comptable",
  DG: "Direction Générale",
  CAISSIER: "Caissier",
  COMPTABLE: "Comptable",
  ADMIN_CAISSE: "Administrateur caisse",
  AUDITEUR: "Auditeur",
};

export interface EtapeCircuit {
  ordre: number;
  role: RoleEtape;
  /** Étape requise seulement si montant > seuilMin (null = toujours) */
  seuilMin?: number | null;
}

export interface CircuitFige {
  typeDemande: TypeDemandeCaisse;
  regleRefus: RegleRefus;
  roleAval: RoleAval;
  justificatifsObligatoires?: boolean;
  etapes: EtapeCircuit[];
}

/** Statuts dans lesquels une décision de validation est attendue */
export const STATUTS_EN_VALIDATION: string[] = Object.values(STATUT_DE_ROLE);

/** Étapes réellement requises pour cette demande, dans l'ordre */
export function etapesRequises(circuit: CircuitFige, montant: number, aUnSuperieur: boolean): EtapeCircuit[] {
  return [...circuit.etapes]
    .sort((a, b) => a.ordre - b.ordre)
    .filter((e) => (e.role === "SUPERIEUR" ? aUnSuperieur : true))
    .filter((e) => e.seuilMin == null || montant > e.seuilMin);
}

export interface Position {
  statut: StatutCaisse;
  /** Ordre de l'étape en cours (0 = plus aucune étape de validation) */
  etape: number;
}

function position(e: EtapeCircuit | undefined, sinon: StatutCaisse): Position {
  return e ? { statut: STATUT_DE_ROLE[e.role], etape: e.ordre } : { statut: sinon, etape: 0 };
}

/** À la soumission : première étape requise (aucune → approuvée d'office) */
export function premiereEtape(requises: EtapeCircuit[]): Position {
  return position(requises[0], STATUTS.APPROUVEE);
}

/** Après un accord à l'étape `ordre` */
export function apresAccord(requises: EtapeCircuit[], ordre: number): Position {
  return position(
    requises.find((e) => e.ordre > ordre),
    STATUTS.APPROUVEE,
  );
}

/** Après un refus à l'étape `ordre`, selon la règle du circuit */
export function apresRefus(requises: EtapeCircuit[], ordre: number, regle: RegleRefus): Position {
  if (regle === "RETOUR_DEMANDEUR") return { statut: STATUTS.RETOURNEE, etape: 0 };
  const precedentes = requises.filter((e) => e.ordre < ordre);
  return position(precedentes[precedentes.length - 1], STATUTS.RETOURNEE);
}

/** Étapes aval, après l'approbation : qui fait quoi, dans quel état */
export const ETAPES_AVAL = {
  editerPiece: { depuis: STATUTS.APPROUVEE, vers: STATUTS.PIECE_EDITEE },
  decaisser: { depuis: STATUTS.PIECE_EDITEE, vers: STATUTS.FONDS_DECAISSES },
  archiverBon: { depuis: STATUTS.FONDS_DECAISSES, vers: STATUTS.BON_ARCHIVE },
  comptabiliser: { depuis: STATUTS.BON_ARCHIVE, vers: STATUTS.COMPTABILISEE },
} as const;

/** Le demandeur peut corriger sa demande tant qu'elle est chez lui */
export function estModifiable(statut: string): boolean {
  return statut === STATUTS.BROUILLON || statut === STATUTS.RETOURNEE;
}

/** Annulation possible tant que la pièce n'est pas éditée */
export function estAnnulable(statut: string): boolean {
  return estModifiable(statut) || STATUTS_EN_VALIDATION.includes(statut) || statut === STATUTS.APPROUVEE;
}

/** Montant saisi (texte ou nombre) → FCFA entier strictement positif, ou null */
export function lireMontant(valeur: unknown): number | null {
  const texte = typeof valeur === "number" ? String(valeur) : typeof valeur === "string" ? valeur : "";
  const nettoye = texte.replace(/[\s  ]/g, "");
  if (!/^\d{1,13}$/.test(nettoye)) return null;
  const n = Number(nettoye);
  return n > 0 && Number.isSafeInteger(n) ? n : null;
}

/** Contrôle d'un circuit saisi par l'administrateur */
export function circuitValide(c: { regleRefus?: string; roleAval?: string; etapes?: unknown }): string | null {
  if (c.regleRefus !== "RETOUR_DEMANDEUR" && c.regleRefus !== "RETOUR_ETAPE_PRECEDENTE") return "Règle de refus inconnue.";
  if (c.roleAval !== "CAISSIER" && c.roleAval !== "COMPTABLE") return "Rôle aval inconnu (CAISSIER ou COMPTABLE).";
  if (!Array.isArray(c.etapes) || c.etapes.length === 0) return "Le circuit doit compter au moins une étape.";
  const vus = new Set<string>();
  for (const e of c.etapes as EtapeCircuit[]) {
    if (!["SUPERIEUR", "TRESORIER", "DFC", "DG"].includes(e?.role)) return `Rôle d'étape inconnu : ${e?.role}.`;
    if (!Number.isInteger(e.ordre) || e.ordre < 1) return "Chaque étape doit avoir un ordre entier ≥ 1.";
    if (vus.has(e.role)) return `Le rôle ${e.role} apparaît deux fois.`;
    vus.add(e.role);
    if (e.seuilMin != null && (!Number.isSafeInteger(e.seuilMin) || e.seuilMin < 0)) return "Seuil invalide.";
  }
  return null;
}
