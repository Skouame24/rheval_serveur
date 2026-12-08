import { Body, Controller, Delete, Get, Param, Post, Query } from "@nestjs/common";
import { JoursFeriesService } from "./jours-feries.service";
import { Roles, UtilisateurCourant } from "../../../common/auth/auth.decorators";
import { ROLES_PILOTAGE_RH, type UtilisateurAuth } from "../../../common/auth/auth.constants";

/**
 * Jours fériés : consultables par tous (calendrier, décompte affiché),
 * ajout et suppression réservés à la RH.
 */
@Controller("jours-feries")
export class JoursFeriesController {
  constructor(private readonly service: JoursFeriesService) {}

  @Get()
  liste(@Query("annee") annee?: string) {
    const a = Number(annee);
    return this.service.liste(Number.isInteger(a) && a > 1900 && a < 2200 ? a : new Date().getFullYear());
  }

  @Roles(...ROLES_PILOTAGE_RH)
  @Post()
  ajouter(@Body() body: { date?: string; libelle?: string }, @UtilisateurCourant() u: UtilisateurAuth) {
    return this.service.ajouter(body ?? {}, u.nom || u.email);
  }

  @Roles(...ROLES_PILOTAGE_RH)
  @Delete(":id")
  supprimer(@Param("id") id: string) {
    return this.service.supprimer(id);
  }
}
