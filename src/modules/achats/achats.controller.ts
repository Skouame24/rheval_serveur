// ============================================================
// modules/achats/achats.controller.ts — routes /achats
// Identité : toujours celle du jeton vérifié par le garde global.
// Autorisations : contrôlées dans les services (rôle + étape).
// ============================================================

import { Controller, Get } from "@nestjs/common";
import { UtilisateurCourant } from "../../common/auth/auth.decorators";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { AchatsService } from "./achats.service";

@Controller("achats")
export class AchatsController {
  constructor(private readonly achats: AchatsService) {}

  @Get("moi")
  moi(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.achats.moi(u);
  }

  @Get("categories")
  categories() {
    return this.achats.categories();
  }
}
