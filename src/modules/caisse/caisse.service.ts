// ============================================================
// modules/caisse/caisse.service.ts
// Demandes de caisse : saisie, circuit de validation, pièce,
// décaissement, bon signé, comptabilisation.
// Chaque contrôle d'autorisation est fait ici, côté serveur :
// l'interface ne fait qu'afficher les actions permises.
// ============================================================

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash } from "crypto";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { PrismaCaisseService } from "../../prisma-caisse/prisma-caisse.service";
import { CaisseAccesService } from "./caisse-acces.service";
import { CaisseEvenementsService, formatFcfa } from "./caisse-evenements.service";
import { genererPiecePdf } from "./piece-pdf";
import {
  ETAPES_AVAL,
  LIBELLE_TYPE_DEMANDE,
  TYPES_DEMANDE,
  STATUTS,
  STATUTS_EN_VALIDATION,
  apresAccord,
  apresRefus,
  circuitValide,
  estAnnulable,
  estModifiable,
  etapesRequises,
  lireMontant,
  premiereEtape,
  type CircuitFige,
  type EtapeCircuit,
  type RoleEtape,
} from "./caisse.workflow";

export interface FichierRecu {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface SaisieDemande {
  type?: string;
  montant?: unknown;
  motif?: string;
  beneficiaire?: string;
}

const TAILLE_MAX = 5 * 1024 * 1024;
const MAX_JUSTIFICATIFS = 10;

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

const INCLUSIONS = {
  fichiers: { select: { id: true, nature: true, nomFichier: true, mimeType: true, tailleOctets: true, hashSha256: true, deposeParId: true, createdAt: true } },
  validations: { orderBy: { createdAt: "asc" as const } },
  piece: true,
  ecriture: true,
};

@Injectable()
export class CaisseService {
  constructor(
    private readonly prisma: PrismaCaisseService,
    private readonly acces: CaisseAccesService,
    private readonly evenements: CaisseEvenementsService,
  ) {}

  // ─────────────────────────── Lecture ───────────────────────────

  async moi(u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    const [superieur, estResponsable] = await Promise.all([this.acces.superieurDe(u.id), this.acces.estResponsable(u.id)]);
    return { id: u.id, nom: u.nom ?? null, roles, superieur, estResponsable, voitTout: this.acces.voitTout(roles) };
  }

  private async demandeVisible(id: string, u: UtilisateurAuth, roles?: string[]) {
    this.prisma.verifierDisponible();
    const d = await this.prisma.demandes_caisse.findUnique({ where: { id }, include: INCLUSIONS });
    if (!d) throw new NotFoundException("Demande de caisse introuvable.");
    const r = roles ?? (await this.acces.roles(u));
    const visible = d.demandeurId === u.id || d.superieurId === u.id || this.acces.voitTout(r);
    if (!visible) throw new NotFoundException("Demande de caisse introuvable.");
    return d;
  }

  /** Étape de validation en cours, lue dans le circuit figé de la demande */
  private etapeEnCours(d: { circuit: unknown; etapeCourante: number }): EtapeCircuit | null {
    const c = d.circuit as CircuitFige | null;
    return c?.etapes.find((e) => e.ordre === d.etapeCourante) ?? null;
  }

  /** Raison pour laquelle u ne peut pas décider (null = il peut) */
  private refusDecision(d: { demandeurId: string; superieurId: string | null; statut: string; circuit: unknown; etapeCourante: number; validations: Array<{ valideurId: string; decision: string; ordre: number; createdAt: Date }>; soumiseLe: Date | null }, u: UtilisateurAuth, roles: string[]): string | null {
    if (!STATUTS_EN_VALIDATION.includes(d.statut)) return "Cette demande n'attend aucune validation.";
    const etape = this.etapeEnCours(d);
    if (!etape) return "Étape de validation introuvable.";
    if (d.demandeurId === u.id) return "Vous ne pouvez pas valider votre propre demande.";
    const habilite = etape.role === "SUPERIEUR" ? d.superieurId === u.id : roles.includes(etape.role);
    if (!habilite) return "Cette étape attend une autre personne.";
    // Chaque niveau du circuit valide, comme sur le schéma de la DFC : une personne qui occupe
    // deux niveaux (ex. responsable et DFC) valide à chacun, et chaque validation est tracée.
    return null;
  }

  private async peutAgirAval(d: { demandeurId: string; circuit: unknown }, u: UtilisateurAuth, roles: string[]): Promise<boolean> {
    const roleAval = (d.circuit as unknown as CircuitFige | null)?.roleAval ?? "CAISSIER";
    return roles.includes(roleAval) && d.demandeurId !== u.id;
  }

  /** Actions que u peut faire maintenant sur cette demande (affichage des boutons) */
  private async actions(d: Awaited<ReturnType<CaisseService["demandeVisible"]>>, u: UtilisateurAuth, roles: string[]): Promise<string[]> {
    const a: string[] = [];
    const demandeur = d.demandeurId === u.id;
    if (demandeur && estModifiable(d.statut)) a.push("modifier", "soumettre", "joindre");
    if (demandeur && estAnnulable(d.statut)) a.push("annuler");
    if (!this.refusDecision(d, u, roles)) a.push("decider");
    const aval = await this.peutAgirAval(d, u, roles);
    if (aval && d.statut === ETAPES_AVAL.editerPiece.depuis) a.push("editerPiece");
    if (aval && d.statut === ETAPES_AVAL.decaisser.depuis) a.push("decaisser");
    if (aval && d.statut === ETAPES_AVAL.archiverBon.depuis) a.push("archiverBon");
    if (roles.includes("COMPTABLE") && d.statut === ETAPES_AVAL.comptabiliser.depuis && d.demandeurId !== u.id) a.push("comptabiliser");
    if (d.piece) a.push("imprimerPiece");
    return a;
  }

  private versJson<T extends { montant: bigint }>(d: T) {
    return JSON.parse(JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));
  }

  async detail(id: string, u: UtilisateurAuth) {
    const roles = await this.acces.roles(u);
    const d = await this.demandeVisible(id, u, roles);
    const [mouvement, journal] = await Promise.all([
      this.prisma.mouvements_caisse.findUnique({ where: { demandeId: id }, include: { caisse: { select: { libelle: true } } } }),
      this.prisma.journal_audit_caisse.findMany({
        where: { objet: "demande", objetId: id },
        orderBy: { createdAt: "asc" },
        select: { id: true, acteurNom: true, action: true, createdAt: true },
      }),
    ]);
    return {
      ...this.versJson(d),
      mouvement: mouvement ? this.versJson(mouvement) : null,
      journal,
      etape: this.etapeEnCours(d),
      actions: await this.actions(d, u, roles),
    };
  }

  /** vue : mes (mes demandes), a-traiter (ce qui attend une action de ma part), toutes (selon mes droits) */
  async lister(u: UtilisateurAuth, vue: string) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    const sansFichiers = { validations: { select: { valideurId: true, decision: true, ordre: true, createdAt: true } }, piece: { select: { numero: true } } };

    if (vue === "a-traiter") {
      const candidates = await this.prisma.demandes_caisse.findMany({
        where: { statut: { in: [...STATUTS_EN_VALIDATION, STATUTS.APPROUVEE, STATUTS.PIECE_EDITEE, STATUTS.FONDS_DECAISSES, STATUTS.BON_ARCHIVE] }, demandeurId: { not: u.id } },
        include: sansFichiers,
        orderBy: { updatedAt: "asc" },
        take: 500,
      });
      const retenues = [];
      for (const d of candidates) {
        const aval = await this.peutAgirAval(d, u, roles);
        const ok =
          !this.refusDecision(d, u, roles) ||
          (aval && [STATUTS.APPROUVEE, STATUTS.PIECE_EDITEE, STATUTS.FONDS_DECAISSES].includes(d.statut as never)) ||
          (roles.includes("COMPTABLE") && d.statut === STATUTS.BON_ARCHIVE);
        if (ok) retenues.push(d);
      }
      return retenues.map((d) => ({ ...this.versJson(d), etape: this.etapeEnCours(d) }));
    }

    const where =
      vue === "toutes" && this.acces.voitTout(roles)
        ? {}
        : vue === "toutes"
          ? { OR: [{ demandeurId: u.id }, { superieurId: u.id }] }
          : { demandeurId: u.id };
    const liste = await this.prisma.demandes_caisse.findMany({ where, include: sansFichiers, orderBy: { createdAt: "desc" }, take: 500 });
    return liste.map((d) => ({ ...this.versJson(d), etape: this.etapeEnCours(d) }));
  }

  // ─────────────────────────── Saisie ───────────────────────────

  private lireSaisie(dto: SaisieDemande, partielle = false) {
    const data: { type?: string; montant?: bigint; motif?: string; beneficiaire?: string | null } = {};
    if (dto.type !== undefined || !partielle) {
      if (!TYPES_DEMANDE.includes(dto.type as never)) throw new BadRequestException("Type de demande : AVANCE, DEPENSE ou REMBOURSEMENT.");
      data.type = dto.type;
    }
    if (dto.montant !== undefined || !partielle) {
      const m = lireMontant(dto.montant);
      if (m === null) throw new BadRequestException("Montant invalide : un nombre entier de FCFA, supérieur à zéro.");
      data.montant = BigInt(m);
    }
    if (dto.motif !== undefined || !partielle) {
      const motif = (dto.motif ?? "").trim();
      if (motif.length < 5) throw new BadRequestException("Précisez le motif (5 caractères au moins).");
      data.motif = motif.slice(0, 1000);
    }
    if (dto.beneficiaire !== undefined) data.beneficiaire = dto.beneficiaire.trim().slice(0, 200) || null;
    return data;
  }

  /** Numéro suivant, par année, jamais réattribué (compteur en base, incrément atomique) */
  private async numero(prefixe: string): Promise<string> {
    const annee = new Date().getFullYear();
    const cle = `${prefixe}-${annee}`;
    for (let essai = 0; essai < 3; essai++) {
      try {
        const c = await this.prisma.compteurs_caisse.upsert({
          where: { cle },
          create: { cle, valeur: 1 },
          update: { valeur: { increment: 1 } },
        });
        return `AGY-${prefixe}-${annee}-${String(c.valeur).padStart(5, "0")}`;
      } catch (e) {
        // deux créations simultanées du compteur de l'année : on réessaie
        if (essai === 2) throw e;
      }
    }
    throw new ConflictException("Numérotation indisponible, réessayez.");
  }

  async creer(u: UtilisateurAuth, dto: SaisieDemande, ip?: string) {
    this.prisma.verifierDisponible();
    const data = this.lireSaisie(dto);
    const superieur = await this.acces.superieurDe(u.id);
    const d = await this.prisma.demandes_caisse.create({
      data: {
        reference: await this.numero("CAI"),
        type: data.type!,
        montant: data.montant!,
        motif: data.motif!,
        beneficiaire: data.beneficiaire ?? null,
        demandeurId: u.id,
        demandeurNom: u.nom ?? (await this.acces.nomDe(u.id)),
        superieurId: superieur?.id ?? null,
        superieurNom: superieur?.nom ?? null,
      },
    });
    await this.acces.tracer(u, "CREATION", "demande", d.id, ip, undefined, d);
    return this.versJson(d);
  }

  async modifier(id: string, u: UtilisateurAuth, dto: SaisieDemande, ip?: string) {
    const d = await this.demandeVisible(id, u);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur modifie sa demande.");
    if (!estModifiable(d.statut)) throw new BadRequestException("Cette demande n'est plus modifiable.");
    const data = this.lireSaisie(dto, true);
    if (data.type && data.type !== d.type && d.circuit) throw new BadRequestException("Le type ne change plus après une première soumission.");
    const maj = await this.prisma.demandes_caisse.update({ where: { id }, data });
    await this.acces.tracer(u, "MODIFICATION", "demande", id, ip, { montant: d.montant, motif: d.motif, type: d.type, beneficiaire: d.beneficiaire }, data);
    return this.versJson(maj);
  }

  private controlerFichier(f: FichierRecu | undefined) {
    if (!f?.buffer?.length) throw new BadRequestException("Aucun fichier reçu.");
    if (!["application/pdf", "image/jpeg", "image/png"].includes(f.mimetype)) throw new BadRequestException("Format accepté : PDF, JPG ou PNG.");
    if (f.size > TAILLE_MAX) throw new BadRequestException("Fichier trop volumineux (5 Mo au plus).");
    if (!signatureValide(f.mimetype, f.buffer)) throw new BadRequestException("Le contenu du fichier ne correspond pas à son format.");
  }

  async ajouterJustificatif(id: string, u: UtilisateurAuth, f: FichierRecu | undefined, ip?: string) {
    const d = await this.demandeVisible(id, u);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur joint des justificatifs.");
    if (!estModifiable(d.statut)) throw new BadRequestException("Les justificatifs ne se modifient plus après la soumission.");
    this.controlerFichier(f);
    if (d.fichiers.filter((x) => x.nature === "JUSTIFICATIF").length >= MAX_JUSTIFICATIFS) {
      throw new BadRequestException(`${MAX_JUSTIFICATIFS} justificatifs au plus.`);
    }
    const hash = createHash("sha256").update(f!.buffer).digest("hex");
    if (d.fichiers.some((x) => x.hashSha256 === hash)) throw new BadRequestException("Ce fichier est déjà joint à la demande.");
    const fichier = await this.prisma.fichiers_caisse.create({
      data: {
        demandeId: id,
        nature: "JUSTIFICATIF",
        nomFichier: nomPropre(f!.originalname),
        mimeType: f!.mimetype,
        tailleOctets: f!.size,
        hashSha256: hash,
        contenu: new Uint8Array(f!.buffer),
        deposeParId: u.id,
      },
      select: INCLUSIONS.fichiers.select,
    });
    await this.acces.tracer(u, "AJOUT_JUSTIFICATIF", "demande", id, ip, undefined, fichier);
    return fichier;
  }

  async retirerJustificatif(id: string, fichierId: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.demandeVisible(id, u);
    if (d.demandeurId !== u.id || !estModifiable(d.statut)) throw new ForbiddenException("Ce justificatif ne peut plus être retiré.");
    const f = d.fichiers.find((x) => x.id === fichierId && x.nature === "JUSTIFICATIF");
    if (!f) throw new NotFoundException("Justificatif introuvable.");
    await this.prisma.fichiers_caisse.delete({ where: { id: fichierId } });
    await this.acces.tracer(u, "RETRAIT_JUSTIFICATIF", "demande", id, ip, f, undefined);
    return { success: true };
  }

  async lireFichier(fichierId: string, u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    const f = await this.prisma.fichiers_caisse.findUnique({ where: { id: fichierId } });
    if (!f) throw new NotFoundException("Fichier introuvable.");
    await this.demandeVisible(f.demandeId, u);
    return f;
  }

  // ─────────────────────────── Circuit ───────────────────────────

  async soumettre(id: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.demandeVisible(id, u);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur soumet sa demande.");
    if (!estModifiable(d.statut)) throw new BadRequestException("Cette demande est déjà soumise.");

    // Circuit figé à la première soumission ; une resoumission garde le même
    let circuit = d.circuit as unknown as CircuitFige | null;
    if (!circuit) {
      const c = await this.prisma.circuits_caisse.findUnique({ where: { typeDemande: d.type } });
      if (!c) throw new BadRequestException("Aucun circuit de validation n'est paramétré pour ce type de demande.");
      circuit = {
        typeDemande: d.type as CircuitFige["typeDemande"],
        regleRefus: c.regleRefus as CircuitFige["regleRefus"],
        roleAval: c.roleAval as CircuitFige["roleAval"],
        justificatifsObligatoires: c.justificatifsObligatoires,
        etapes: c.etapes as unknown as EtapeCircuit[],
      };
    }
    if (circuit.justificatifsObligatoires && d.fichiers.filter((x) => x.nature === "JUSTIFICATIF").length === 0) {
      throw new BadRequestException("Joignez au moins un justificatif (facture, reçu) avant de soumettre.");
    }

    const superieur = d.superieurId ? { id: d.superieurId, nom: d.superieurNom } : await this.acces.superieurDe(u.id);
    const requises = etapesRequises(circuit, Number(d.montant), !!superieur);
    const pos = premiereEtape(requises);
    const maj = await this.prisma.demandes_caisse.update({
      where: { id },
      data: {
        circuit: circuit as object,
        statut: pos.statut,
        etapeCourante: pos.etape,
        soumiseLe: new Date(),
        superieurId: superieur?.id ?? null,
        superieurNom: superieur?.nom ?? null,
        approuveeLe: pos.statut === STATUTS.APPROUVEE ? new Date() : null,
      },
    });
    await this.acces.tracer(u, d.statut === STATUTS.RETOURNEE ? "RESOUMISSION" : "SOUMISSION", "demande", id, ip, { statut: d.statut }, { statut: maj.statut, etape: maj.etapeCourante });
    const evt = { ...maj, roleAval: circuit.roleAval };
    const role = requises.find((e) => e.ordre === pos.etape)?.role;
    if (pos.statut === STATUTS.APPROUVEE) await this.evenements.publier("caisse.demande.approuvee", evt);
    else await this.evenements.publier("caisse.demande.soumise", evt, { role });
    return this.detail(id, u);
  }

  async decider(id: string, u: UtilisateurAuth, dto: { decision?: string; motif?: string }, ip?: string) {
    const roles = await this.acces.roles(u);
    const d = await this.demandeVisible(id, u, roles);
    const refus = this.refusDecision(d, u, roles);
    if (refus) throw new ForbiddenException(refus);
    if (dto.decision !== "OK" && dto.decision !== "NON") throw new BadRequestException("Décision : OK ou NON.");
    const motif = (dto.motif ?? "").trim();
    if (dto.decision === "NON" && motif.length < 5) throw new BadRequestException("Un refus doit être motivé (5 caractères au moins).");

    const circuit = d.circuit as unknown as CircuitFige;
    const etape = this.etapeEnCours(d)!;
    const requises = etapesRequises(circuit, Number(d.montant), !!d.superieurId);
    const pos = dto.decision === "OK" ? apresAccord(requises, etape.ordre) : apresRefus(requises, etape.ordre, circuit.regleRefus);

    // Mise à jour conditionnelle : si quelqu'un a décidé entre-temps, rien n'est écrit
    const maj = await this.prisma.$transaction(async (tx) => {
      const n = await tx.demandes_caisse.updateMany({
        where: { id, statut: d.statut, etapeCourante: d.etapeCourante },
        data: { statut: pos.statut, etapeCourante: pos.etape, approuveeLe: pos.statut === STATUTS.APPROUVEE ? new Date() : undefined },
      });
      if (n.count !== 1) throw new ConflictException("La demande a changé entre-temps. Rechargez la page.");
      await tx.validations_caisse.create({
        data: { demandeId: id, ordre: etape.ordre, role: etape.role, valideurId: u.id, valideurNom: u.nom ?? null, decision: dto.decision!, motif: motif || null },
      });
      return tx.demandes_caisse.findUniqueOrThrow({ where: { id } });
    });

    await this.acces.tracer(u, dto.decision === "OK" ? `VALIDATION_${etape.role}` : `REFUS_${etape.role}`, "demande", id, ip, { statut: d.statut }, { statut: maj.statut, motif: motif || undefined });
    const evt = { ...maj, roleAval: circuit.roleAval };
    const roleSuivant = requises.find((e) => e.ordre === pos.etape)?.role as RoleEtape | undefined;
    if (dto.decision === "OK") {
      if (pos.statut === STATUTS.APPROUVEE) await this.evenements.publier("caisse.demande.approuvee", evt);
      else await this.evenements.publier("caisse.demande.validee", evt, { role: roleSuivant });
    } else {
      await this.evenements.publier("caisse.demande.refusee", evt, { role: roleSuivant, motif, retourAuDemandeur: pos.statut === STATUTS.RETOURNEE });
    }
    return this.detail(id, u);
  }

  async annuler(id: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.demandeVisible(id, u);
    if (d.demandeurId !== u.id) throw new ForbiddenException("Seul le demandeur annule sa demande.");
    if (!estAnnulable(d.statut)) throw new BadRequestException("La pièce est éditée : la demande ne peut plus être annulée.");
    await this.prisma.demandes_caisse.update({ where: { id }, data: { statut: STATUTS.ANNULEE, etapeCourante: 0 } });
    await this.acces.tracer(u, "ANNULATION", "demande", id, ip, { statut: d.statut }, { statut: STATUTS.ANNULEE });
    return this.detail(id, u);
  }

  // ─────────────────────────── Aval ───────────────────────────

  private async exigerAval(id: string, u: UtilisateurAuth, statutAttendu: string) {
    const roles = await this.acces.roles(u);
    const d = await this.demandeVisible(id, u, roles);
    if (d.statut !== statutAttendu) throw new BadRequestException("Cette action n'est pas possible à ce stade du dossier.");
    if (d.demandeurId === u.id) throw new ForbiddenException("Vous ne pouvez pas traiter votre propre demande.");
    if (!(await this.peutAgirAval(d, u, roles))) {
      const role = (d.circuit as unknown as CircuitFige | null)?.roleAval ?? "CAISSIER";
      throw new ForbiddenException(`Action réservée au rôle ${role === "CAISSIER" ? "Caissier" : "Comptable"}.`);
    }
    return d;
  }

  /**
   * Édition et archivage de la pièce de caisse (dépôt GED) : numéro unique, séquentiel,
   * jamais réattribué ; le PDF est produit ici et archivé dans le dossier avec son empreinte.
   */
  async editerPiece(id: string, u: UtilisateurAuth, ip?: string) {
    const d = await this.exigerAval(id, u, ETAPES_AVAL.editerPiece.depuis);
    const numero = await this.numero("PC");
    const editeLe = new Date();
    const accords = d.validations.filter((v) => v.decision === "OK" && (!d.soumiseLe || v.createdAt >= d.soumiseLe));
    const pdf = await genererPiecePdf({
      numero,
      reference: d.reference,
      type: d.type,
      demandeurNom: d.demandeurNom,
      beneficiaire: d.beneficiaire,
      motif: d.motif,
      montant: Number(d.montant),
      editeLe,
      editeurNom: u.nom ?? null,
      validations: accords.map((v) => ({ role: v.role, valideurNom: v.valideurNom, createdAt: v.createdAt })),
    });
    const hash = createHash("sha256").update(pdf).digest("hex");
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.demandes_caisse.updateMany({ where: { id, statut: d.statut }, data: { statut: ETAPES_AVAL.editerPiece.vers } });
      if (n.count !== 1) throw new ConflictException("La demande a changé entre-temps. Rechargez la page.");
      await tx.pieces_caisse.create({ data: { numero, demandeId: id, editeurId: u.id, editeurNom: u.nom ?? null, editeeLe: editeLe } });
      await tx.fichiers_caisse.create({
        data: { demandeId: id, nature: "PIECE", nomFichier: `Piece-de-caisse-${numero}.pdf`, mimeType: "application/pdf", tailleOctets: pdf.length, hashSha256: hash, contenu: new Uint8Array(pdf), deposeParId: u.id },
      });
    });
    await this.acces.tracer(u, "EDITION_ARCHIVAGE_PIECE", "demande", id, ip, { statut: d.statut }, { statut: ETAPES_AVAL.editerPiece.vers, numero, hash });
    await this.evenements.publier("caisse.piece.editee", { ...d, statut: ETAPES_AVAL.editerPiece.vers });
    return this.detail(id, u);
  }

  /** Remise physique des fonds : contrôle du solde et débit de la caisse dans la même transaction */
  async decaisser(id: string, u: UtilisateurAuth, dto: { caisseId?: string; beneficiaire?: string }, ip?: string) {
    const d = await this.exigerAval(id, u, ETAPES_AVAL.decaisser.depuis);
    const caisse = dto.caisseId
      ? await this.prisma.caisses.findUnique({ where: { id: dto.caisseId } })
      : await this.prisma.caisses.findFirst({ where: { actif: true }, orderBy: { createdAt: "asc" } });
    if (!caisse || !caisse.actif) throw new BadRequestException("Aucune caisse active : créez-en une dans les paramètres.");
    const beneficiaire = (dto.beneficiaire ?? d.beneficiaire ?? d.demandeurNom ?? "").trim() || null;

    const mouvement = await this.prisma.$transaction(async (tx) => {
      // Débit conditionnel : deux décaissements simultanés ne peuvent pas rendre le solde négatif
      const debit = await tx.caisses.updateMany({
        where: { id: caisse.id, solde: { gte: d.montant } },
        data: { solde: { decrement: d.montant } },
      });
      if (debit.count !== 1) {
        throw new BadRequestException(`Solde insuffisant dans « ${caisse.libelle} » pour décaisser ${formatFcfa(d.montant)}.`);
      }
      const apres = await tx.caisses.findUniqueOrThrow({ where: { id: caisse.id }, select: { solde: true } });
      const n = await tx.demandes_caisse.updateMany({ where: { id, statut: d.statut }, data: { statut: ETAPES_AVAL.decaisser.vers, caisseId: caisse.id } });
      if (n.count !== 1) throw new ConflictException("La demande a changé entre-temps. Rechargez la page.");
      return tx.mouvements_caisse.create({
        data: {
          caisseId: caisse.id,
          demandeId: id,
          sens: "SORTIE",
          montant: d.montant,
          soldeApres: apres.solde,
          libelle: `${LIBELLE_TYPE_DEMANDE[d.type] ?? d.type} ${d.reference} – pièce ${d.piece?.numero ?? ""}`.trim(),
          effectueParId: u.id,
          effectueParNom: u.nom ?? null,
          beneficiaire,
        },
      });
    });
    await this.acces.tracer(u, "DECAISSEMENT", "demande", id, ip, { statut: d.statut, solde: caisse.solde }, { statut: ETAPES_AVAL.decaisser.vers, solde: mouvement.soldeApres, caisse: caisse.libelle });
    await this.evenements.publier("caisse.fonds.decaisses", { ...d, statut: ETAPES_AVAL.decaisser.vers });
    return this.detail(id, u);
  }

  /** Scan du bon de caisse signé : rattache l'étape physique (hors GED) au dossier numérique */
  async archiverBon(id: string, u: UtilisateurAuth, f: FichierRecu | undefined, ip?: string) {
    const d = await this.exigerAval(id, u, ETAPES_AVAL.archiverBon.depuis);
    this.controlerFichier(f);
    const hash = createHash("sha256").update(f!.buffer).digest("hex");
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.demandes_caisse.updateMany({ where: { id, statut: d.statut }, data: { statut: ETAPES_AVAL.archiverBon.vers } });
      if (n.count !== 1) throw new ConflictException("La demande a changé entre-temps. Rechargez la page.");
      await tx.fichiers_caisse.create({
        data: { demandeId: id, nature: "BON", nomFichier: nomPropre(f!.originalname), mimeType: f!.mimetype, tailleOctets: f!.size, hashSha256: hash, contenu: new Uint8Array(f!.buffer), deposeParId: u.id },
      });
    });
    await this.acces.tracer(u, "ARCHIVAGE_BON", "demande", id, ip, { statut: d.statut }, { statut: ETAPES_AVAL.archiverBon.vers, hash });
    await this.evenements.publier("caisse.bon.archive", { ...d, statut: ETAPES_AVAL.archiverBon.vers });
    return this.detail(id, u);
  }

  async comptabiliser(id: string, u: UtilisateurAuth, dto: { compte?: string }, ip?: string) {
    const roles = await this.acces.roles(u);
    const d = await this.demandeVisible(id, u, roles);
    if (d.statut !== ETAPES_AVAL.comptabiliser.depuis) throw new BadRequestException("Le bon de caisse doit être archivé avant la comptabilisation.");
    if (!roles.includes("COMPTABLE")) throw new ForbiddenException("Action réservée au rôle Comptable.");
    if (d.demandeurId === u.id) throw new ForbiddenException("Vous ne pouvez pas comptabiliser votre propre demande.");
    // Séparation des tâches : celui qui a décaissé ne comptabilise pas, s'il existe un autre comptable
    const mvt = await this.prisma.mouvements_caisse.findUnique({ where: { demandeId: id } });
    if (mvt?.effectueParId === u.id) {
      const autres = (await this.acces.porteurs("COMPTABLE")).filter((x) => x !== u.id && x !== d.demandeurId);
      if (autres.length > 0) throw new ForbiddenException("Vous avez décaissé ce dossier : un autre comptable doit le comptabiliser.");
    }
    const compte = (dto.compte ?? "").trim().slice(0, 30) || null;
    const libelle =
      d.type === "DEPENSE"
        ? `Dépense de caisse ${d.reference} (mouvement et facture)`
        : d.type === "REMBOURSEMENT"
          ? `Remboursement de frais ${d.reference} (mouvement et justificatifs)`
          : `Avance de caisse ${d.reference}`;
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.demandes_caisse.updateMany({ where: { id, statut: d.statut }, data: { statut: ETAPES_AVAL.comptabiliser.vers } });
      if (n.count !== 1) throw new ConflictException("La demande a changé entre-temps. Rechargez la page.");
      await tx.ecritures_comptables.create({
        data: { demandeId: id, reference: d.piece?.numero ?? d.reference, compte, libelle, montant: d.montant, comptableId: u.id, comptableNom: u.nom ?? null },
      });
    });
    await this.acces.tracer(u, "COMPTABILISATION", "demande", id, ip, { statut: d.statut }, { statut: ETAPES_AVAL.comptabiliser.vers, compte });
    await this.evenements.publier("caisse.mouvement.comptabilise", { ...d, statut: ETAPES_AVAL.comptabiliser.vers });
    return this.detail(id, u);
  }

  /** Export des écritures (CSV « ; », UTF-8 avec BOM pour Excel) */
  async exporterEcritures(u: UtilisateurAuth, du?: string, au?: string): Promise<string> {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    if (!["COMPTABLE", "DFC", "ADMIN_CAISSE", "AUDITEUR"].some((r) => roles.includes(r))) throw new ForbiddenException("Export réservé à la comptabilité et à la DFC.");
    const debut = du ? new Date(du) : new Date(new Date().getFullYear(), 0, 1);
    const fin = au ? new Date(`${au}T23:59:59`) : new Date();
    if (isNaN(debut.getTime()) || isNaN(fin.getTime())) throw new BadRequestException("Dates invalides (AAAA-MM-JJ).");
    const ecritures = await this.prisma.ecritures_comptables.findMany({
      where: { createdAt: { gte: debut, lte: fin } },
      include: { demande: { select: { reference: true, type: true, demandeurNom: true, motif: true } } },
      orderBy: { createdAt: "asc" },
    });
    const cellule = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lignes = [
      ["Date", "Pièce", "Demande", "Type", "Compte", "Libellé", "Montant (FCFA)", "Demandeur", "Motif", "Comptable"].map(cellule).join(";"),
      ...ecritures.map((e) =>
        [e.createdAt.toISOString().slice(0, 10), e.reference, e.demande.reference, e.demande.type, e.compte, e.libelle, Number(e.montant), e.demande.demandeurNom, e.demande.motif, e.comptableNom]
          .map(cellule)
          .join(";"),
      ),
    ];
    return "﻿" + lignes.join("\r\n");
  }

  // ─────────────────────────── Paramétrage ───────────────────────────

  private async exigerRoles(u: UtilisateurAuth, autorises: string[], message: string) {
    this.prisma.verifierDisponible();
    const roles = await this.acces.roles(u);
    if (!autorises.some((r) => roles.includes(r))) throw new ForbiddenException(message);
    return roles;
  }

  async listerCaisses(u: UtilisateurAuth) {
    await this.exigerRoles(u, ["TRESORIER", "DFC", "DG", "CAISSIER", "COMPTABLE", "ADMIN_CAISSE", "AUDITEUR"], "Accès réservé aux rôles financiers.");
    const caisses = await this.prisma.caisses.findMany({ orderBy: { createdAt: "asc" } });
    return caisses.map((c) => ({ ...c, solde: Number(c.solde), plafond: c.plafond == null ? null : Number(c.plafond) }));
  }

  async creerCaisse(u: UtilisateurAuth, dto: { libelle?: string; plafond?: unknown }, ip?: string) {
    await this.exigerRoles(u, ["ADMIN_CAISSE", "DFC"], "Création réservée à la DFC et à l'administrateur.");
    const libelle = (dto.libelle ?? "").trim();
    if (libelle.length < 2) throw new BadRequestException("Donnez un libellé à la caisse.");
    const plafond = dto.plafond === undefined || dto.plafond === null || dto.plafond === "" ? null : lireMontant(dto.plafond);
    if (dto.plafond && plafond === null) throw new BadRequestException("Plafond invalide.");
    const c = await this.prisma.caisses.create({ data: { libelle, plafond: plafond === null ? null : BigInt(plafond) } });
    await this.acces.tracer(u, "CREATION_CAISSE", "caisse", c.id, ip, undefined, c);
    return { ...c, solde: Number(c.solde), plafond: c.plafond == null ? null : Number(c.plafond) };
  }

  /** Alimentation de la caisse (entrée de fonds) */
  async approvisionner(caisseId: string, u: UtilisateurAuth, dto: { montant?: unknown; libelle?: string }, ip?: string) {
    await this.exigerRoles(u, ["TRESORIER", "DFC"], "Alimentation réservée à la Trésorerie et à la DFC.");
    const montant = lireMontant(dto.montant);
    if (montant === null) throw new BadRequestException("Montant invalide.");
    const libelle = (dto.libelle ?? "").trim() || "Approvisionnement de la caisse";
    const mvt = await this.prisma.$transaction(async (tx) => {
      const c = await tx.caisses.findUnique({ where: { id: caisseId } });
      if (!c || !c.actif) throw new NotFoundException("Caisse introuvable ou inactive.");
      const maj = await tx.caisses.update({ where: { id: caisseId }, data: { solde: { increment: BigInt(montant) } } });
      if (c.plafond != null && maj.solde > c.plafond) throw new BadRequestException(`Le plafond de la caisse (${formatFcfa(c.plafond)}) serait dépassé.`);
      return tx.mouvements_caisse.create({
        data: { caisseId, sens: "ENTREE", montant: BigInt(montant), soldeApres: maj.solde, libelle: libelle.slice(0, 200), effectueParId: u.id, effectueParNom: u.nom ?? null },
      });
    });
    await this.acces.tracer(u, "APPROVISIONNEMENT", "caisse", caisseId, ip, undefined, mvt);
    return this.versJson(mvt);
  }

  async mouvements(caisseId: string, u: UtilisateurAuth) {
    await this.exigerRoles(u, ["TRESORIER", "DFC", "DG", "CAISSIER", "COMPTABLE", "ADMIN_CAISSE", "AUDITEUR"], "Accès réservé aux rôles financiers.");
    const liste = await this.prisma.mouvements_caisse.findMany({ where: { caisseId }, orderBy: { createdAt: "desc" }, take: 300 });
    return liste.map((m) => this.versJson(m));
  }

  async listerHabilitations(u: UtilisateurAuth) {
    await this.exigerRoles(u, ["ADMIN_CAISSE", "DFC", "AUDITEUR"], "Accès réservé à l'administration de la caisse.");
    return this.prisma.habilitations_caisse.findMany({ where: { actif: true }, orderBy: [{ role: "asc" }, { userNom: "asc" }] });
  }

  async ajouterHabilitation(u: UtilisateurAuth, dto: { userId?: string; role?: string }, ip?: string) {
    await this.exigerRoles(u, ["ADMIN_CAISSE"], "Attribution réservée à l'administrateur de la caisse.");
    const roles = ["TRESORIER", "DFC", "DG", "CAISSIER", "COMPTABLE", "ADMIN_CAISSE", "AUDITEUR"];
    if (!dto.role || !roles.includes(dto.role)) throw new BadRequestException("Rôle inconnu.");
    if (!dto.userId) throw new BadRequestException("Choisissez une personne.");
    const nom = await this.acces.nomDe(dto.userId);
    if (!nom) throw new BadRequestException("Cette personne n'est pas connue du portail (elle doit s'être connectée ou avoir été importée de l'annuaire).");
    const h = await this.prisma.habilitations_caisse.upsert({
      where: { userId_role: { userId: dto.userId, role: dto.role } },
      create: { userId: dto.userId, role: dto.role, userNom: nom, creeParId: u.id },
      update: { actif: true, userNom: nom },
    });
    await this.acces.tracer(u, "ATTRIBUTION_ROLE", "habilitation", h.id, ip, undefined, h);
    return h;
  }

  async retirerHabilitation(u: UtilisateurAuth, id: string, ip?: string) {
    await this.exigerRoles(u, ["ADMIN_CAISSE"], "Retrait réservé à l'administrateur de la caisse.");
    const h = await this.prisma.habilitations_caisse.findUnique({ where: { id } });
    if (!h) throw new NotFoundException("Habilitation introuvable.");
    await this.prisma.habilitations_caisse.update({ where: { id }, data: { actif: false } });
    await this.acces.tracer(u, "RETRAIT_ROLE", "habilitation", id, ip, h, { actif: false });
    return { success: true };
  }

  async annuaire(u: UtilisateurAuth, q: string) {
    await this.exigerRoles(u, ["ADMIN_CAISSE"], "Recherche réservée à l'administrateur de la caisse.");
    return this.acces.rechercherAnnuaire(q);
  }

  async listerCircuits(u: UtilisateurAuth) {
    this.prisma.verifierDisponible();
    void u;
    return this.prisma.circuits_caisse.findMany({ orderBy: { typeDemande: "asc" } });
  }

  async modifierCircuit(u: UtilisateurAuth, type: string, dto: { regleRefus?: string; roleAval?: string; etapes?: unknown; justificatifsObligatoires?: boolean }, ip?: string) {
    await this.exigerRoles(u, ["ADMIN_CAISSE"], "Paramétrage réservé à l'administrateur de la caisse.");
    const avant = await this.prisma.circuits_caisse.findUnique({ where: { typeDemande: type } });
    if (!avant) throw new NotFoundException("Circuit introuvable.");
    const erreur = circuitValide(dto);
    if (erreur) throw new BadRequestException(erreur);
    const maj = await this.prisma.circuits_caisse.update({
      where: { typeDemande: type },
      data: {
        regleRefus: dto.regleRefus!,
        roleAval: dto.roleAval!,
        etapes: dto.etapes as object,
        justificatifsObligatoires: dto.justificatifsObligatoires ?? avant.justificatifsObligatoires,
        version: { increment: 1 },
      },
    });
    await this.acces.tracer(u, "MODIFICATION_CIRCUIT", "circuit", maj.id, ip, avant, maj);
    return maj;
  }

  async journal(u: UtilisateurAuth, limite = 200) {
    await this.exigerRoles(u, ["ADMIN_CAISSE", "AUDITEUR", "DFC"], "Journal réservé à l'audit et à la DFC.");
    return this.prisma.journal_audit_caisse.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(Math.max(limite, 1), 1000) });
  }
}
