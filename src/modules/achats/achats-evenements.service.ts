// ============================================================
// modules/achats/achats-evenements.service.ts
// Événements achats.* (note technique § 6.4) : notifications du
// portail (cloche + e-mail selon les préférences) et trace dans les logs.
// Une notification qui échoue ne bloque jamais l'action.
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { NotificationsService } from "../notifications/notifications.service";
import { AchatsAccesService } from "./achats-acces.service";
import { LIBELLE_ROLE, type RoleEtape } from "./achats.workflow";

export type EvenementAchats =
  | "achats.demande.soumise"
  | "achats.demande.validee"
  | "achats.demande.retournee"
  | "achats.demande.rejetee"
  | "achats.budget.engage"
  | "achats.commande.emise"
  | "achats.reception.enregistree"
  | "achats.demande.livree";

export interface DemandeEvenement {
  id: string;
  numero: string | null;
  demandeurId: string;
  demandeurNom: string | null;
  beneficiaireId: string;
  superieurId: string | null;
  objet: string;
}

export function formatFcfa(montant: bigint | number): string {
  return `${Number(montant).toLocaleString("fr-FR").replace(/[  ]/g, " ")} FCFA`;
}

@Injectable()
export class AchatsEvenementsService {
  private readonly logger = new Logger("AchatsEvenements");

  constructor(
    private readonly notifications: NotificationsService,
    private readonly acces: AchatsAccesService,
  ) {}

  private async envoyer(userId: string, titre: string, message: string, type: "INFO" | "ACTION" | "VALIDATION" | "ALERTE", lien: string) {
    try {
      await this.notifications.createNotification({ userId, titre, message, type, application: "achats", lien });
    } catch (e) {
      this.logger.warn(`Notification non envoyée à ${userId} : ${e instanceof Error ? e.message : e}`);
    }
  }

  private ref(d: DemandeEvenement): string {
    return `${d.numero ?? "Demande"} (${d.objet})`;
  }

  /** Prévient les personnes attendues à une étape (jamais le demandeur ni le bénéficiaire) */
  async notifierEtape(d: DemandeEvenement, role: RoleEtape): Promise<void> {
    const lien = `/achats/demandes/${d.id}`;
    const cibles = role === "N1" ? (d.superieurId ? [d.superieurId] : []) : await this.acces.porteurs(role);
    const destinataires = cibles.filter((id) => id !== d.demandeurId && id !== d.beneficiaireId);
    const deQui = d.demandeurNom ?? "un collaborateur";
    if (destinataires.length === 0) {
      // Personne ne peut agir : on alerte l'administration plutôt que de laisser la demande dormir
      for (const id of await this.acces.porteurs("ADMIN_ACHATS")) {
        await this.envoyer(id, `Personne pour traiter : ${LIBELLE_ROLE[role]}`, `${this.ref(d)} de ${deQui} attend « ${LIBELLE_ROLE[role]} », mais personne n'a ce rôle.`, "ALERTE", "/achats/reglages");
      }
      this.logger.warn(`Aucun destinataire ${role} pour ${d.numero}`);
      return;
    }
    const texte: Record<RoleEtape, [string, string]> = {
      N1: ["Besoin à valider", `${deQui} exprime un besoin : ${this.ref(d)}. Confirmez qu'il est réel.`],
      RH: ["Besoin à vérifier (RH)", `${this.ref(d)} de ${deQui} : vérifiez qu'il correspond au poste.`],
      ACHATS: ["Besoin à chiffrer", `${this.ref(d)} de ${deQui} est validé : consultez les fournisseurs et saisissez le prix retenu.`],
      FINANCE: ["Budget à valider", `${this.ref(d)} de ${deQui} est chiffrée : validez le budget et engagez la dépense.`],
      DG: ["Validation de la Direction générale", `${this.ref(d)} de ${deQui} dépasse le seuil de validation de la Direction générale.`],
    };
    for (const id of destinataires) await this.envoyer(id, texte[role][0], texte[role][1], "ACTION", lien);
  }

  async publier(
    evenement: EvenementAchats,
    d: DemandeEvenement,
    extra: { role?: RoleEtape | null; motif?: string; montant?: bigint; numeroBc?: string; parRole?: RoleEtape } = {},
  ): Promise<void> {
    this.logger.log(`${evenement} ${d.numero ?? d.id}`);
    const lien = `/achats/demandes/${d.id}`;
    switch (evenement) {
      case "achats.demande.soumise":
        if (extra.role) await this.notifierEtape(d, extra.role);
        return;
      case "achats.demande.validee":
        if (extra.role) {
          await this.notifierEtape(d, extra.role);
          await this.envoyer(d.demandeurId, "Votre demande avance", `${this.ref(d)} : prochaine étape, ${LIBELLE_ROLE[extra.role]}.`, "INFO", lien);
        }
        return;
      case "achats.demande.retournee":
        if (extra.role === "ACHATS") {
          await this.notifierEtape(d, "ACHATS");
          await this.envoyer(d.demandeurId, "Nouveau chiffrage demandé", `${this.ref(d)} : la Finance demande aux Achats de revoir le prix. Motif : ${extra.motif ?? "non précisé"}.`, "INFO", lien);
        } else {
          await this.envoyer(d.demandeurId, `Demande à corriger : ${d.numero ?? ""}`.trim(), `${this.ref(d)} vous est renvoyée${extra.parRole ? ` par ${LIBELLE_ROLE[extra.parRole]}` : ""}. Motif : ${extra.motif ?? "non précisé"}. Corrigez-la puis envoyez-la de nouveau.`, "ALERTE", lien);
        }
        return;
      case "achats.demande.rejetee":
        await this.envoyer(d.demandeurId, `Demande rejetée : ${d.numero ?? ""}`.trim(), `${this.ref(d)} est rejetée${extra.parRole ? ` par ${LIBELLE_ROLE[extra.parRole]}` : ""}. Motif : ${extra.motif ?? "non précisé"}.`, "ALERTE", lien);
        return;
      case "achats.budget.engage":
        if (extra.role) {
          await this.notifierEtape(d, extra.role);
          return;
        }
        await this.envoyer(d.demandeurId, "Budget validé", `${this.ref(d)} : le budget est validé${extra.montant ? ` (${formatFcfa(extra.montant)})` : ""}. Le service Achats va passer commande.`, "VALIDATION", lien);
        for (const id of await this.acces.porteurs("ACHATS")) {
          if (id !== d.demandeurId) await this.envoyer(id, "Commande à passer", `${this.ref(d)} : budget engagé, émettez le bon de commande.`, "ACTION", lien);
        }
        return;
      case "achats.commande.emise":
        await this.envoyer(d.demandeurId, "Commande passée", `${this.ref(d)} : bon de commande ${extra.numeroBc ?? ""} émis au fournisseur.`.replace(/ +:/, " :"), "INFO", lien);
        return;
      case "achats.reception.enregistree":
        await this.envoyer(d.demandeurId, "Matériel reçu", `${this.ref(d)} : le matériel est arrivé et a été contrôlé. Le service Achats va vous le remettre.`, "INFO", lien);
        return;
      case "achats.demande.livree":
        await this.envoyer(d.beneficiaireId, "Matériel remis", `${this.ref(d)} : le matériel vous a été remis. La demande est terminée.`, "VALIDATION", lien);
        if (d.demandeurId !== d.beneficiaireId) await this.envoyer(d.demandeurId, "Demande terminée", `${this.ref(d)} : le matériel a été remis au bénéficiaire.`, "INFO", lien);
        return;
    }
  }
}
