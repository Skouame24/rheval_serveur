// ============================================================
// modules/caisse/caisse-evenements.service.ts
// Événements émis par l'application (caisse.demande.soumise, …).
// Aujourd'hui : notifications portail + e-mail, et trace dans les logs.
// Demain : le même point d'entrée alimentera la comptabilité / un bus.
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { NotificationsService } from "../notifications/notifications.service";
import { CaisseAccesService } from "./caisse-acces.service";
import { LIBELLE_ROLE, type RoleEtape } from "./caisse.workflow";

export type EvenementCaisse =
  | "caisse.demande.soumise"
  | "caisse.demande.validee"
  | "caisse.demande.refusee"
  | "caisse.demande.approuvee"
  | "caisse.piece.editee"
  | "caisse.fonds.decaisses"
  | "caisse.bon.archive"
  | "caisse.mouvement.comptabilise";

export interface DemandeEvenement {
  id: string;
  reference: string;
  type: string;
  demandeurId: string;
  demandeurNom: string | null;
  superieurId: string | null;
  montant: bigint | number;
  statut: string;
  roleAval?: string;
}

const NATURE: Record<string, string> = { AVANCE: "Avance de caisse", DEPENSE: "Dépense de caisse" };

export function formatFcfa(montant: bigint | number): string {
  return `${Number(montant).toLocaleString("fr-FR").replace(/ | /g, " ")} FCFA`;
}

@Injectable()
export class CaisseEvenementsService {
  private readonly logger = new Logger("CaisseEvenements");

  constructor(
    private readonly notifications: NotificationsService,
    private readonly acces: CaisseAccesService,
  ) {}

  private async envoyer(userId: string, titre: string, message: string, type: "INFO" | "ACTION" | "VALIDATION" | "ALERTE", lien: string) {
    try {
      await this.notifications.createNotification({ userId, titre, message, type, application: "caisse", lien });
    } catch (e) {
      this.logger.warn(`Notification non envoyée à ${userId} : ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Prévient les personnes attendues à une étape de validation (jamais le demandeur lui-même) */
  async notifierValideurs(d: DemandeEvenement, role: RoleEtape): Promise<void> {
    const lien = `/caisse/demandes/${d.id}`;
    const resume = `${NATURE[d.type] ?? d.type} ${d.reference} de ${d.demandeurNom ?? "un collaborateur"} : ${formatFcfa(d.montant)}`;
    const cibles = role === "SUPERIEUR" ? (d.superieurId ? [d.superieurId] : []) : await this.acces.porteurs(role);
    const valideurs = cibles.filter((id) => id !== d.demandeurId);
    if (valideurs.length === 0) {
      // Personne ne peut décider : on alerte les administrateurs plutôt que de laisser la demande dormir
      for (const id of await this.acces.porteurs("ADMIN_CAISSE")) {
        await this.envoyer(id, `Aucun valideur : ${LIBELLE_ROLE[role]}`, `${resume}. Aucune personne habilitée (${LIBELLE_ROLE[role]}) ne peut la valider.`, "ALERTE", "/caisse/parametres");
      }
      this.logger.warn(`Aucun valideur ${role} pour ${d.reference}`);
      return;
    }
    for (const id of valideurs) {
      await this.envoyer(id, `Pièce de caisse à valider`, `${resume}. Votre validation (${LIBELLE_ROLE[role]}) est attendue.`, "ACTION", lien);
    }
  }

  async publier(evenement: EvenementCaisse, d: DemandeEvenement, extra: { role?: RoleEtape; motif?: string; retourAuDemandeur?: boolean } = {}): Promise<void> {
    this.logger.log(`${evenement} ${d.reference} (${d.statut})`);
    const lien = `/caisse/demandes/${d.id}`;
    const nature = NATURE[d.type] ?? d.type;
    const montant = formatFcfa(d.montant);

    switch (evenement) {
      case "caisse.demande.soumise":
      case "caisse.demande.validee":
        if (extra.role) await this.notifierValideurs(d, extra.role);
        if (evenement === "caisse.demande.validee") {
          await this.envoyer(d.demandeurId, `Votre demande avance`, `${nature} ${d.reference} (${montant}) : en attente de ${LIBELLE_ROLE[extra.role ?? ""] ?? "l'étape suivante"}.`, "INFO", lien);
        }
        return;
      case "caisse.demande.refusee":
        if (extra.retourAuDemandeur) {
          await this.envoyer(d.demandeurId, `Demande retournée : ${d.reference}`, `${nature} (${montant}) vous est retournée. Motif : ${extra.motif ?? "non précisé"}. Corrigez-la puis soumettez-la de nouveau.`, "ALERTE", lien);
        } else if (extra.role) {
          await this.notifierValideurs(d, extra.role);
          await this.envoyer(d.demandeurId, `Demande renvoyée à l'étape précédente`, `${nature} ${d.reference} est renvoyée à ${LIBELLE_ROLE[extra.role]}. Motif : ${extra.motif ?? "non précisé"}.`, "INFO", lien);
        }
        return;
      case "caisse.demande.approuvee": {
        await this.envoyer(d.demandeurId, `Demande approuvée : ${d.reference}`, `${nature} (${montant}) est approuvée. La pièce de caisse va être éditée.`, "VALIDATION", lien);
        for (const id of await this.acces.porteurs(d.roleAval ?? "CAISSIER")) {
          if (id !== d.demandeurId) await this.envoyer(id, `Pièce de caisse à éditer`, `${nature} ${d.reference} (${montant}) est approuvée : éditez la pièce de caisse.`, "ACTION", lien);
        }
        return;
      }
      case "caisse.piece.editee":
        await this.envoyer(d.demandeurId, `Pièce de caisse éditée`, `${nature} ${d.reference} : la pièce est éditée. Présentez-vous à la caisse pour la remise des fonds.`, "INFO", lien);
        return;
      case "caisse.fonds.decaisses":
        return;
      case "caisse.bon.archive":
        for (const id of await this.acces.porteurs("COMPTABLE")) {
          await this.envoyer(id, `Mouvement à comptabiliser`, `${nature} ${d.reference} (${montant}) : bon archivé, mouvement à comptabiliser.`, "ACTION", lien);
        }
        return;
      case "caisse.mouvement.comptabilise":
        await this.envoyer(d.demandeurId, `Dossier clos : ${d.reference}`, `${nature} (${montant}) est comptabilisée. Le dossier est clos.`, "INFO", lien);
        return;
    }
  }
}
