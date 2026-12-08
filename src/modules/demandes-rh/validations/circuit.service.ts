// ============================================================
// modules/demandes-rh/validations/circuit.service.ts
// Le circuit d'une demande, écrit à UN seul endroit :
//   - quelle est la prochaine étape (N+1 → DRH → DG → approuvée),
//     selon la configuration du type et la présence d'un N+1 ;
//   - qui prévenir à cette étape (le N+1, toute l'équipe RH, le DG).
// Utilisé à la création, au renvoi après correction et à chaque visa.
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../../prisma/prisma.service";
import { estPdg } from "../../../common/auth/auth.constants";
import { NotificationsService, applicationDeCategorie, lienDemandesRh } from "../../notifications/notifications.service";
import { StatutDemandeRH } from "../constants/statuts-demande.constant";

export interface TypeCircuit {
  libelle: string;
  categorie: string;
  workflowN1: boolean;
  workflowDrh: boolean;
  workflowDg: boolean;
  seuilDgJours: number;
}

export interface DemandeCircuit {
  salarieId: string;
  salarieNom: string | null;
  managerId: string | null;
  nombreJours: unknown;
  typeDemande: TypeCircuit;
}

/** 1 = N+1, 2 = DRH, 3 = DG, 4 = approuvée */
export type Etape = 1 | 2 | 3 | 4;

const STATUT_DE_L_ETAPE: Record<Etape, StatutDemandeRH> = {
  1: StatutDemandeRH.EN_ATTENTE_N1,
  2: StatutDemandeRH.EN_ATTENTE_DRH,
  3: StatutDemandeRH.EN_ATTENTE_DG,
  4: StatutDemandeRH.APPROUVEE,
};

const LIBELLE_ETAPE: Record<Etape, string> = {
  1: "votre responsable (N+1)",
  2: "la Direction des Ressources Humaines",
  3: "la Direction Générale",
  4: "la décision finale",
};

@Injectable()
export class CircuitService {
  private readonly logger = new Logger(CircuitService.name);

  constructor(
    private readonly prismaShared: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Première étape requise à partir de `depuis` (incluse).
   * - N+1 : si le type l'exige ET que le salarié a un responsable (sinon on passe à la suite)
   * - DRH : si le type l'exige
   * - DG  : si le type l'exige et que la durée dépasse le seuil (0 = toujours)
   */
  etapeSuivante(demande: DemandeCircuit, depuis: Etape): { statut: StatutDemandeRH; etape: Etape } {
    const t = demande.typeDemande;
    const jours = Number(demande.nombreJours);
    const requise: Record<Etape, boolean> = {
      1: t.workflowN1 && !!demande.managerId,
      2: t.workflowDrh,
      3: t.workflowDg && (t.seuilDgJours === 0 || jours > t.seuilDgJours),
      4: true,
    };
    for (const e of [1, 2, 3, 4] as Etape[]) {
      if (e >= depuis && requise[e]) return { statut: STATUT_DE_L_ETAPE[e], etape: e };
    }
    return { statut: StatutDemandeRH.APPROUVEE, etape: 4 };
  }

  libelleEtape(etape: Etape): string {
    return LIBELLE_ETAPE[etape];
  }

  /** Comptes RH (RH, DRH) : toute l'équipe, pas « le premier trouvé » */
  async equipeRh(): Promise<string[]> {
    const rh = await this.prismaShared.utilisateurs_cache.findMany({
      where: { role: { in: ["RH", "DRH"] } },
      select: { id_microsoft: true },
    });
    return rh.map((u) => u.id_microsoft);
  }

  /** Direction Générale : reconnue comme pour les droits (intitulé de poste ou EMAILS_PDG) */
  async directionGenerale(): Promise<string[]> {
    const comptes = await this.prismaShared.utilisateurs_cache.findMany({
      select: { id_microsoft: true, poste: true, email: true },
    });
    return comptes.filter((c) => estPdg(c.poste, c.email)).map((c) => c.id_microsoft);
  }

  /** Prévient la ou les personnes qui doivent agir à cette étape, et informe le salarié. */
  async notifierEtape(demande: DemandeCircuit, statut: StatutDemandeRH): Promise<void> {
    const t = demande.typeDemande;
    const application = applicationDeCategorie(t.categorie);
    const nom = demande.salarieNom || "Un collaborateur";
    const resume = `${t.libelle} (${Number(demande.nombreJours)} j)`;
    const envoyer = async (
      userId: string,
      titre: string,
      message: string,
      type: "INFO" | "ACTION" | "VALIDATION" | "ALERTE",
      lien: string,
    ) => {
      try {
        await this.notificationsService.createNotification({ userId, titre, message, type, application, lien });
      } catch (e) {
        this.logger.warn(`Notification non envoyée à ${userId} : ${e instanceof Error ? e.message : e}`);
      }
    };

    const valider = lienDemandesRh(t.categorie, "validations");
    const mesDemandes = lienDemandesRh(t.categorie, "demandes");

    if (statut === StatutDemandeRH.EN_ATTENTE_N1 && demande.managerId) {
      await envoyer(demande.managerId, `Demande à valider : ${nom}`, `${nom} demande : ${resume}. Votre avis est attendu.`, "ACTION", valider);
      return;
    }
    if (statut === StatutDemandeRH.EN_ATTENTE_DRH) {
      for (const id of await this.equipeRh()) {
        await envoyer(id, `Demande à viser (RH) : ${nom}`, `${resume} pour ${nom}, en attente du contrôle RH.`, "ACTION", valider);
      }
      await envoyer(demande.salarieId, `Votre demande avance`, `Votre demande (${resume}) est en attente de ${LIBELLE_ETAPE[2]}.`, "INFO", mesDemandes);
      return;
    }
    if (statut === StatutDemandeRH.EN_ATTENTE_DG) {
      for (const id of await this.directionGenerale()) {
        await envoyer(id, `Demande à valider (Direction) : ${nom}`, `${resume} pour ${nom}, contrôlée par la RH, en attente de votre accord.`, "ACTION", valider);
      }
      await envoyer(demande.salarieId, `Votre demande avance`, `Votre demande (${resume}) est en attente de ${LIBELLE_ETAPE[3]}.`, "INFO", mesDemandes);
      return;
    }
    if (statut === StatutDemandeRH.APPROUVEE) {
      await envoyer(demande.salarieId, `Demande approuvée : ${t.libelle}`, `Votre demande (${resume}) est approuvée. La RH va éditer votre titre officiel.`, "VALIDATION", mesDemandes);
      const registre = application === "missions" ? "/absences/missions/registre" : "/absences/registre";
      for (const id of await this.equipeRh()) {
        await envoyer(id, `Titre à éditer : ${nom}`, `${resume} pour ${nom} est approuvée. Éditez le titre officiel.`, "ACTION", registre);
      }
    }
  }
}
