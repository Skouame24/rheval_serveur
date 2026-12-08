import { Controller, Get, Put, Post, Body, Param, Query, Headers } from "@nestjs/common";
import { SoldesService } from "./soldes.service";
import { AjusterSoldeDto } from "./dto/ajuster-solde.dto";
import { Roles, UtilisateurCourant } from "../../../common/auth/auth.decorators";
import { ROLES_PILOTAGE_RH, type UtilisateurAuth } from "../../../common/auth/auth.constants";

const anneeDe = (annee?: string) => {
  const a = annee ? parseInt(annee, 10) : NaN;
  return Number.isInteger(a) && a > 1900 && a < 2200 ? a : new Date().getFullYear();
};

@Controller("soldes-conges")
export class SoldesController {
  constructor(private readonly soldesService: SoldesService) {}

  /** Solde du salarié connecté (congés payés + récupérations) */
  @Get("mon-solde")
  async getMonSolde(@Headers("x-user-id") userId?: string, @Query("annee") annee?: string) {
    return this.soldesService.getSoldeSalarie(userId as string, anneeDe(annee));
  }

  @Roles(...ROLES_PILOTAGE_RH)
  @Get("collaborateur/:salarieId")
  async getSoldeSalarie(@Param("salarieId") salarieId: string, @Query("annee") annee?: string) {
    return this.soldesService.getSoldeSalarie(salarieId, anneeDe(annee));
  }

  @Roles(...ROLES_PILOTAGE_RH)
  @Get("tous")
  async getAllSoldes(@Query("annee") annee?: string) {
    return this.soldesService.getAllSoldes(anneeDe(annee));
  }

  /** Ajustement unitaire des droits (tracé dans l'historique) */
  @Roles(...ROLES_PILOTAGE_RH)
  @Put("collaborateur/:salarieId/ajuster")
  async ajusterSolde(
    @Param("salarieId") salarieId: string,
    @Body() dto: AjusterSoldeDto,
    @UtilisateurCourant() u: UtilisateurAuth,
    @Query("annee") annee?: string
  ) {
    return this.soldesService.ajusterSolde(salarieId, dto, u.nom || u.email, anneeDe(annee));
  }

  /** Historique des ajustements et imports d'un salarié */
  @Roles(...ROLES_PILOTAGE_RH)
  @Get("collaborateur/:salarieId/historique")
  async historique(@Param("salarieId") salarieId: string, @Query("annee") annee?: string) {
    return this.soldesService.historique(salarieId, anneeDe(annee));
  }

  /** Import des soldes réels : lignes « e-mail ; jours acquis ; reliquat » collées depuis Excel */
  @Roles(...ROLES_PILOTAGE_RH)
  @Post("import")
  async importer(@Body() body: { texte?: string; annee?: number }, @UtilisateurCourant() u: UtilisateurAuth) {
    return this.soldesService.importer(body?.texte, u.nom || u.email, anneeDe(body?.annee ? String(body.annee) : undefined));
  }

  /** Récupérations : crédits d'un salarié */
  @Roles(...ROLES_PILOTAGE_RH)
  @Get("collaborateur/:salarieId/recuperations")
  async listeRecuperations(@Param("salarieId") salarieId: string, @Query("annee") annee?: string) {
    return this.soldesService.listeCreditsRecuperation(salarieId, anneeDe(annee));
  }

  /** Récupérations : créditer (ou corriger avec un nombre négatif) des jours gagnés */
  @Roles(...ROLES_PILOTAGE_RH)
  @Post("collaborateur/:salarieId/recuperations")
  async crediterRecuperation(
    @Param("salarieId") salarieId: string,
    @Body() body: { jours?: number; motif?: string },
    @UtilisateurCourant() u: UtilisateurAuth,
    @Query("annee") annee?: string
  ) {
    return this.soldesService.crediterRecuperation(salarieId, body ?? {}, u.nom || u.email, anneeDe(annee));
  }
}
