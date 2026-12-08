import { Injectable, NotFoundException, BadRequestException, Logger } from "@nestjs/common";
import { PrismaDemandesService } from "../../../prisma-demandes/prisma-demandes.service";
import type { Prisma } from "@prisma-demandes/client";
import { PrismaService } from "../../../prisma/prisma.service";
import { CreateDemandeDto } from "./dto/create-demande.dto";
import { UpdateTypeWorkflowDto } from "./dto/update-type-workflow.dto";
import { StatutDemandeRH } from "../constants/statuts-demande.constant";
import { calculerNombreJoursOuvres } from "../utils/date-calcul.util";
import { SoldesService } from "../soldes/soldes.service";
import { DocumentsService } from "../documents/documents.service";
import { NotificationsService, applicationDeCategorie, lienDemandesRh } from "../../notifications/notifications.service";
import { DelegationsService } from "../validations/delegations.service";
import { CircuitService } from "../validations/circuit.service";
import { JoursFeriesService } from "../jours-feries/jours-feries.service";
import type { UtilisateurAuth } from "../../../common/auth/auth.constants";

/** Détails d'ordre de mission / de commande d'intervention : objet JSON simple, 20 Ko au plus */
function detailsMissionValides(details: unknown): Prisma.InputJsonValue | undefined {
  if (details === undefined || details === null) return undefined;
  if (typeof details !== "object" || Array.isArray(details)) {
    throw new BadRequestException("Détails de mission invalides.");
  }
  const json = JSON.stringify(details);
  if (json.length > 20_000) {
    throw new BadRequestException("Détails de mission trop volumineux.");
  }
  return JSON.parse(json) as Prisma.InputJsonValue;
}

@Injectable()
export class DemandesService {
  private readonly logger = new Logger(DemandesService.name);
  private static cachedAllDemandes: { data: any[]; timestamp: number } | null = null;

  public static clearAllDemandesCache() {
    DemandesService.cachedAllDemandes = null;
  }

  constructor(
    private readonly prismaDemandes: PrismaDemandesService,
    private readonly prismaShared: PrismaService,
    private readonly soldesService: SoldesService,
    private readonly documentsService: DocumentsService,
    private readonly notificationsService: NotificationsService,
    private readonly delegationsService: DelegationsService,
    private readonly circuit: CircuitService,
    private readonly joursFeries: JoursFeriesService,
  ) {}

  async getTypesDemande() {
    return this.prismaDemandes.types_demande.findMany({
      where: { actif: true },
      orderBy: { categorie: "asc" },
    });
  }

  async updateTypeWorkflow(idOrCode: string, dto: UpdateTypeWorkflowDto) {
    const existing = await this.prismaDemandes.types_demande.findFirst({
      where: {
        OR: [{ id: idOrCode }, { code: idOrCode }],
      },
    });

    if (!existing) {
      throw new NotFoundException(`Type de demande '${idOrCode}' introuvable.`);
    }

    return this.prismaDemandes.types_demande.update({
      where: { id: existing.id },
      data: {
        ...(dto.workflowN1 !== undefined && { workflowN1: dto.workflowN1 }),
        ...(dto.workflowDrh !== undefined && { workflowDrh: dto.workflowDrh }),
        ...(dto.workflowDg !== undefined && { workflowDg: dto.workflowDg }),
        ...(dto.seuilDgJours !== undefined && { seuilDgJours: dto.seuilDgJours }),
        ...(dto.pieceRequise !== undefined && { pieceRequise: dto.pieceRequise }),
        ...(dto.delaiMinJours !== undefined && { delaiMinJours: dto.delaiMinJours }),
        ...(dto.dureeMaxJours !== undefined && { dureeMaxJours: dto.dureeMaxJours }),
        ...(dto.libelle !== undefined && { libelle: dto.libelle }),
        ...(dto.description !== undefined && { description: dto.description }),
      },
    });
  }

  async verifierChevauchement(salarieId: string, debut: Date, fin: Date, excludeId?: string): Promise<boolean> {
    const existing = await this.prismaDemandes.demandes_rh.findFirst({
      where: {
        salarieId,
        id: excludeId ? { not: excludeId } : undefined,
        statut: {
          notIn: [StatutDemandeRH.ANNULEE, StatutDemandeRH.REFUSEE],
        },
        OR: [
          {
            dateDebut: { lte: fin },
            dateFin: { gte: debut },
          },
        ],
      },
    });

    return !!existing;
  }

  async createDemande(salarieId: string, dto: CreateDemandeDto) {
    const dDebut = new Date(dto.dateDebut);
    const dFin = new Date(dto.dateFin);

    if (dDebut > dFin) {
      throw new BadRequestException("La date de début doit être antérieure ou égale à la date de fin.");
    }

    // 1. Informations collaborateur depuis l'annuaire partagé
    const salarie = await this.prismaShared.utilisateurs_cache.findFirst({
      where: {
        OR: [
          { id_microsoft: salarieId },
          { email: salarieId },
        ],
      },
    });

    const actualSalarieId = salarie ? salarie.id_microsoft : salarieId;
    const nomComplet = salarie ? salarie.nom : "Collaborateur";
    const email = salarie ? salarie.email : null;
    const poste = salarie ? salarie.poste : null;
    const direction = salarie ? salarie.departement : null;
    const managerId = salarie ? salarie.managerId : null;

    // 2. Type de demande (auto-création résiliente pour INTERVENTION_TERRAIN si non initialisé)
    let typeDemande = await this.prismaDemandes.types_demande.findUnique({
      where: { code: dto.typeCode },
    });
    if (!typeDemande && dto.typeCode === "INTERVENTION_TERRAIN") {
      typeDemande = await this.prismaDemandes.types_demande.create({
        data: {
          code: "INTERVENTION_TERRAIN",
          libelle: "Fiche d'Intervention Technique",
          categorie: "MISSION",
          necessiteSolde: false,
          pieceRequise: false,
          delaiMinJours: 0,
          dureeMaxJours: 60,
          workflowN1: true,
          workflowDrh: true,
          workflowDg: true,
        },
      });
    }
    if (!typeDemande) {
      throw new NotFoundException(`Type de demande '${dto.typeCode}' inconnu.`);
    }

    // 3. Décompte des jours ouvrés
    // Décompte : week-ends, jours fériés calculés et jours fériés saisis par la RH exclus
    const nombreJours = calculerNombreJoursOuvres(
      dDebut,
      dFin,
      dto.demiJourneeDebut,
      dto.demiJourneeFin,
      await this.joursFeries.saisisEntre(dDebut, dFin)
    );

    // 4. Contrôle de chevauchement calendaire
    const chevauchement = await this.verifierChevauchement(actualSalarieId, dDebut, dFin);
    if (chevauchement) {
      throw new BadRequestException(
        "Vous avez déjà une demande d'absence ou mission validée ou en cours de traitement sur cette période."
      );
    }

    // 5a. Récupération : dans la limite des jours crédités par la RH
    if (typeDemande.code === "RECUPERATION") {
      await this.soldesService.verifierRecuperation(actualSalarieId, nombreJours, dDebut.getFullYear());
    }

    // 5. Contrôle et réservation du solde de congés si applicable
    if (typeDemande.necessiteSolde) {
      const annee = dDebut.getFullYear();
      await this.soldesService.reserverJours(actualSalarieId, nombreJours, annee);
    }

    // 6. Numérotation unique séquentielle
    const numeroDemande = await this.documentsService.genererNumeroDemande(dDebut.getFullYear());

    // 6b. Étape initiale selon le type ET la présence d'un N+1 (sinon : étape suivante)
    const { statut: statutInitial, etape: etapeInitiale } = this.circuit.etapeSuivante(
      { salarieId: actualSalarieId, salarieNom: nomComplet, managerId, nombreJours, typeDemande },
      1,
    );

    // 7. Enregistrement dans la base Demandes RH
    const demande = await this.prismaDemandes.demandes_rh.create({
      data: {
        numeroDemande,
        salarieId: actualSalarieId,
        salarieNom: nomComplet,
        salarieEmail: email,
        salariePoste: poste,
        salarieDirection: direction,
        managerId,
        typeId: typeDemande.id,
        dateDebut: dDebut,
        dateFin: dFin,
        demiJourneeDebut: !!dto.demiJourneeDebut,
        demiJourneeFin: !!dto.demiJourneeFin,
        nombreJours,
        motif: dto.motif,
        destination: dto.destination || null,
        moyenTransport: dto.moyenTransport || null,
        fraisEstimes: dto.fraisEstimes || null,
        detailsMission: detailsMissionValides(dto.details),
        statut: statutInitial,
        etapeCourante: etapeInitiale,
        cycleRejetCount: 0,
      },
      include: {
        typeDemande: true,
      },
    });

    // 8. Journal d'audit
    await this.prismaDemandes.historique_demande.create({
      data: {
        demandeId: demande.id,
        auteurId: salarieId,
        auteurNom: nomComplet,
        action: "SOUMISSION",
        nouveauStatut: statutInitial,
        commentaire:
          `Demande de ${nombreJours} jour(s) soumise par le collaborateur.` +
          (typeDemande.workflowN1 && !managerId ? " Aucun responsable N+1 connu : transmise directement à l'étape suivante." : ""),
      },
    });

    // 9. Prévenir la personne qui doit agir (N+1, RH, DG… selon l'étape)
    await this.circuit.notifierEtape(demande, statutInitial);

    DemandesService.clearAllDemandesCache();
    this.logger.log(`[DemandesService] Demande ${numeroDemande} créée pour ${nomComplet} (${nombreJours} j)`);
    return demande;
  }

  async getMesDemandes(salarieId: string) {
    const salarie = await this.prismaShared.utilisateurs_cache.findFirst({
      where: {
        OR: [
          { id_microsoft: salarieId },
          { email: salarieId },
        ],
      },
    });

    const ids = [salarieId];
    if (salarie) {
      if (salarie.id_microsoft && !ids.includes(salarie.id_microsoft)) ids.push(salarie.id_microsoft);
      if (salarie.email && !ids.includes(salarie.email)) ids.push(salarie.email);
    }

    return this.prismaDemandes.demandes_rh.findMany({
      where: {
        OR: [
          { salarieId: { in: ids } },
          ...(salarie?.email ? [{ salarieEmail: salarie.email }] : []),
        ],
      },
      include: {
        typeDemande: true,
        piecesJointes: { select: { id: true, nomFichier: true, mimeType: true, tailleOctets: true, createdAt: true } },
        validations: {
          orderBy: { dateDecision: "asc" },
        },
        historique: {
          orderBy: { createdAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async getAllDemandes() {
    if (DemandesService.cachedAllDemandes && Date.now() - DemandesService.cachedAllDemandes.timestamp < 15 * 1000) {
      return DemandesService.cachedAllDemandes.data;
    }
    const data = await this.prismaDemandes.demandes_rh.findMany({
      include: {
        typeDemande: true,
        piecesJointes: { select: { id: true, nomFichier: true, mimeType: true, tailleOctets: true, createdAt: true } },
        validations: {
          orderBy: { dateDecision: "asc" },
        },
        historique: {
          orderBy: { createdAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    DemandesService.cachedAllDemandes = { data, timestamp: Date.now() };
    return data;
  }

  /**
   * Règle de visibilité des demandes (congés, maladie, missions…) :
   * - RH, DRH, ADMIN et PDG : toutes ;
   * - les autres (directeurs compris) : les leurs, celles de leurs
   *   collaborateurs directs et des équipes de ceux-ci (N+2), et celles
   *   des équipes dont ils assurent l'intérim.
   * Renvoie null quand tout est visible.
   */
  private async filtreVisibilite(u: UtilisateurAuth): Promise<((d: any) => boolean) | null> {
    if (u.pdg || ["RH", "DRH", "ADMIN"].includes(u.role)) return null;
    const moi = [u.id, u.email].filter(Boolean).map((x) => x.toLowerCase());
    const delegations = await this.delegationsService.getActiveDelegationsForInterim(u.id);
    // Mes collaborateurs directs : je vois aussi les demandes de LEURS équipes (N+2)
    const directs = await this.prismaShared.utilisateurs_cache.findMany({
      where: { managerId: u.id },
      select: { id_microsoft: true },
    });
    const managers = new Set([
      ...moi,
      ...delegations.map((d) => (d.managerId || "").toLowerCase()),
      ...directs.map((d) => d.id_microsoft.toLowerCase()),
    ]);
    return (d: any) =>
      moi.includes((d.salarieId || "").toLowerCase()) ||
      moi.includes((d.salarieEmail || "").toLowerCase()) ||
      managers.has((d.managerId || "").toLowerCase());
  }

  async getDemandesVisibles(u: UtilisateurAuth) {
    const toutes = await this.getAllDemandes();
    const filtre = await this.filtreVisibilite(u);
    return filtre ? toutes.filter(filtre) : toutes;
  }

  async getDemandeVisible(id: string, u: UtilisateurAuth) {
    const demande = await this.getDemandeById(id);
    const filtre = await this.filtreVisibilite(u);
    // 404 plutôt que 403 : ne pas révéler l'existence de la demande
    if (filtre && !filtre(demande)) throw new NotFoundException(`Demande #${id} introuvable.`);
    return demande;
  }

  async getDemandeById(id: string) {
    const demande = await this.prismaDemandes.demandes_rh.findUnique({
      where: { id },
      include: {
        typeDemande: true,
        validations: {
          orderBy: { dateDecision: "asc" },
        },
        piecesJointes: { select: { id: true, nomFichier: true, mimeType: true, tailleOctets: true, createdAt: true } },
        historique: {
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!demande) {
      throw new NotFoundException(`Demande #${id} introuvable.`);
    }

    return demande;
  }

  /**
   * Le salarié corrige une demande qui lui a été renvoyée et la soumet à nouveau.
   * Dates, motif et décompte sont recalculés ; le solde réservé suit ; la demande
   * repart au début du circuit.
   */
  async resoumettreDemande(id: string, salarieId: string, dto: CreateDemandeDto) {
    const demande = await this.getDemandeById(id);
    if (demande.salarieId !== salarieId) {
      throw new BadRequestException("Vous ne pouvez corriger que vos propres demandes.");
    }
    if (demande.statut !== StatutDemandeRH.RETOURNEE_EMPLOYE) {
      throw new BadRequestException("Seule une demande qui vous a été renvoyée peut être corrigée.");
    }

    const dDebut = new Date(dto.dateDebut);
    const dFin = new Date(dto.dateFin);
    if (dDebut > dFin) {
      throw new BadRequestException("La date de début doit être antérieure ou égale à la date de fin.");
    }
    if (await this.verifierChevauchement(salarieId, dDebut, dFin, id)) {
      throw new BadRequestException("Vous avez déjà une demande validée ou en cours sur cette période.");
    }

    const nombreJours = calculerNombreJoursOuvres(
      dDebut,
      dFin,
      dto.demiJourneeDebut,
      dto.demiJourneeFin,
      await this.joursFeries.saisisEntre(dDebut, dFin)
    );

    if (demande.typeDemande.code === "RECUPERATION") {
      await this.soldesService.verifierRecuperation(salarieId, nombreJours, dDebut.getFullYear(), id);
    }

    // Solde : on rend les jours réservés, puis on réserve le nouveau décompte
    if (demande.typeDemande.necessiteSolde) {
      await this.soldesService.libererJours(salarieId, Number(demande.nombreJours), demande.dateDebut.getFullYear());
      try {
        await this.soldesService.reserverJours(salarieId, nombreJours, dDebut.getFullYear());
      } catch (e) {
        await this.soldesService.reserverJours(salarieId, Number(demande.nombreJours), demande.dateDebut.getFullYear()).catch(() => {});
        throw e;
      }
    }

    const { statut, etape } = this.circuit.etapeSuivante({ ...demande, nombreJours }, 1);

    const updated = await this.prismaDemandes.demandes_rh.update({
      where: { id },
      data: {
        dateDebut: dDebut,
        dateFin: dFin,
        demiJourneeDebut: !!dto.demiJourneeDebut,
        demiJourneeFin: !!dto.demiJourneeFin,
        nombreJours,
        motif: dto.motif,
        destination: dto.destination ?? demande.destination,
        moyenTransport: dto.moyenTransport ?? demande.moyenTransport,
        fraisEstimes: dto.fraisEstimes ?? demande.fraisEstimes,
        ...(dto.details !== undefined ? { detailsMission: detailsMissionValides(dto.details) } : {}),
        statut,
        etapeCourante: etape,
      },
      include: { typeDemande: true },
    });

    await this.prismaDemandes.historique_demande.create({
      data: {
        demandeId: id,
        auteurId: salarieId,
        auteurNom: demande.salarieNom,
        action: "RESOUMISSION",
        statutPrecedent: demande.statut,
        nouveauStatut: statut,
        commentaire: `Demande corrigée et renvoyée par le collaborateur (${nombreJours} jour(s)).`,
      },
    });

    await this.circuit.notifierEtape(updated, statut);
    DemandesService.clearAllDemandesCache();
    return updated;
  }

  /** Pièce jointe (justificatif) : demandeur ou RH, PDF / JPG / PNG, 5 Mo, 5 fichiers par demande */
  async ajouterPieceJointe(
    id: string,
    fichier: { originalname: string; mimetype: string; size: number; buffer: Buffer } | undefined,
    u: UtilisateurAuth,
  ) {
    const demande = await this.getDemandeVisible(id, u);
    const estRh = u.pdg || ["RH", "DRH", "ADMIN"].includes(u.role);
    if (demande.salarieId !== u.id && !estRh) {
      throw new BadRequestException("Seul le demandeur ou la RH peut joindre un document à cette demande.");
    }
    if (!fichier?.buffer?.length) throw new BadRequestException("Aucun fichier reçu.");
    if (!["application/pdf", "image/jpeg", "image/png"].includes(fichier.mimetype)) {
      throw new BadRequestException("Format accepté : PDF, JPG ou PNG.");
    }
    if (fichier.size > 5 * 1024 * 1024) throw new BadRequestException("Fichier trop volumineux (5 Mo au plus).");
    const deja = await this.prismaDemandes.pieces_jointes_demande.count({ where: { demandeId: id } });
    if (deja >= 5) throw new BadRequestException("5 pièces jointes au plus par demande.");

    // multer lit les noms en latin1 : on les relit en UTF-8 (accents)
    const nom = Buffer.from(fichier.originalname, "latin1").toString("utf8").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "document";
    const pj = await this.prismaDemandes.pieces_jointes_demande.create({
      data: {
        demandeId: id,
        nomFichier: nom,
        cheminFichier: "base",
        mimeType: fichier.mimetype,
        tailleOctets: fichier.size,
        contenu: new Uint8Array(fichier.buffer),
      },
      select: { id: true, nomFichier: true, mimeType: true, tailleOctets: true, createdAt: true },
    });
    DemandesService.clearAllDemandesCache();
    return pj;
  }

  /** Téléchargement : uniquement pour qui voit la demande */
  async lirePieceJointe(pjId: string, u: UtilisateurAuth) {
    const pj = await this.prismaDemandes.pieces_jointes_demande.findUnique({ where: { id: pjId } });
    if (!pj?.contenu) throw new NotFoundException("Pièce jointe introuvable.");
    await this.getDemandeVisible(pj.demandeId, u);
    return pj;
  }

  async annulerDemande(id: string, salarieId: string) {
    const demande = await this.getDemandeById(id);

    if (demande.salarieId !== salarieId) {
      throw new BadRequestException("Vous n'êtes pas autorisé à annuler cette demande.");
    }

    if ([StatutDemandeRH.APPROUVEE, StatutDemandeRH.PERMISSION_EDITEE, StatutDemandeRH.ARCHIVEE].includes(demande.statut as any)) {
      throw new BadRequestException("Une demande déjà approuvée ou éditée ne peut plus être annulée directement.");
    }

    // Libération du solde réservé
    if (demande.typeDemande.necessiteSolde) {
      await this.soldesService.libererJours(
        salarieId,
        Number(demande.nombreJours),
        demande.dateDebut.getFullYear()
      );
    }

    DemandesService.clearAllDemandesCache();
    const updated = await this.prismaDemandes.demandes_rh.update({
      where: { id },
      data: {
        statut: StatutDemandeRH.ANNULEE,
      },
    });

    await this.prismaDemandes.historique_demande.create({
      data: {
        demandeId: id,
        auteurId: salarieId,
        action: "ANNULATION",
        statutPrecedent: demande.statut as any,
        nouveauStatut: StatutDemandeRH.ANNULEE,
        commentaire: "Demande annulée par le collaborateur.",
      },
    });

    return updated;
  }
}
