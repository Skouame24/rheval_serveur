// ============================================================
// modules/achats/achats.controller.ts — routes /achats
// Identité : toujours celle du jeton vérifié par le garde global.
// Autorisations : contrôlées dans AchatsService (rôle + étape).
// ============================================================

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UploadedFile, UploadedFiles, UseInterceptors } from "@nestjs/common";
import { FileInterceptor, FilesInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { UtilisateurCourant } from "../../common/auth/auth.decorators";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { AchatsService, type FichierRecu, type SaisieDemande } from "./achats.service";

/** Garde-fou de transport ; la taille réelle autorisée est le paramètre documents.taille_max_mo */
const LIMITE_FICHIERS = { limits: { fileSize: 20 * 1024 * 1024, files: 5 } };
const LIMITE_FICHIER = { limits: { fileSize: 20 * 1024 * 1024, files: 1 } };

/** Adresse pour le journal d'audit : celle transmise par le portail, puis celle de la connexion */
function adresse(req: Request): string {
  const transmise = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return [transmise, req.ip].filter(Boolean).join(" via ").slice(0, 120);
}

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

  @Get("annuaire")
  annuaire(@Query("q") q = "") {
    return this.achats.annuaire(q);
  }

  // ── Demandes ──
  @Get("demandes")
  lister(@UtilisateurCourant() u: UtilisateurAuth, @Query("vue") vue = "mes") {
    return this.achats.lister(u, vue);
  }

  @Get("demandes/:id")
  detail(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth) {
    return this.achats.detail(id, u);
  }

  @Post("demandes")
  creer(@Body() dto: SaisieDemande, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.creer(u, dto, adresse(req));
  }

  @Put("demandes/:id")
  modifier(@Param("id") id: string, @Body() dto: SaisieDemande, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.modifier(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/soumettre")
  soumettre(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.soumettre(id, u, adresse(req));
  }

  @Post("demandes/:id/annuler")
  annuler(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.annuler(id, u, adresse(req));
  }

  @Post("demandes/:id/decision")
  decider(@Param("id") id: string, @Body() dto: { decision?: string; motif?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.decider(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/chiffrage")
  @UseInterceptors(FilesInterceptor("devis", 5, LIMITE_FICHIERS))
  chiffrer(
    @Param("id") id: string,
    @Body() dto: { montant?: string; fournisseur?: string; commentaire?: string; alternative?: string },
    @UploadedFiles() devis: FichierRecu[] | undefined,
    @UtilisateurCourant() u: UtilisateurAuth,
    @Req() req: Request,
  ) {
    return this.achats.chiffrer(id, u, dto, devis ?? [], adresse(req));
  }

  @Post("demandes/:id/finance")
  deciderFinance(@Param("id") id: string, @Body() dto: { decision?: string; motif?: string; cibleRetour?: string; ligneId?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.deciderFinance(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/revoir-chiffrage")
  revoirChiffrage(@Param("id") id: string, @Body() dto: { motif?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.revoirChiffrage(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/bon-commande")
  emettreBc(@Param("id") id: string, @Body() dto: { montant?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.emettreBonCommande(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/reception")
  @UseInterceptors(FileInterceptor("bonLivraison", LIMITE_FICHIER))
  receptionner(
    @Param("id") id: string,
    @Body() dto: { dateReception?: string; conformite?: string; commentaire?: string },
    @UploadedFile() bl: FichierRecu | undefined,
    @UtilisateurCourant() u: UtilisateurAuth,
    @Req() req: Request,
  ) {
    return this.achats.receptionner(id, u, dto, bl, adresse(req));
  }

  @Post("demandes/:id/remise")
  remettre(@Param("id") id: string, @Body() dto: { dateRemise?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.remettre(id, u, dto, adresse(req));
  }

  @Get("fichiers/:fid")
  async fichier(@Param("fid") fid: string, @UtilisateurCourant() u: UtilisateurAuth, @Res() res: Response) {
    const f = await this.achats.lireFichier(fid, u);
    res.setHeader("Content-Type", f.mimeType);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(f.nomFichier)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(Buffer.from(f.contenu as Uint8Array));
  }

  // ── Budget ──
  @Get("lignes-budgetaires")
  lignes(@UtilisateurCourant() u: UtilisateurAuth, @Query("exercice") exercice?: string) {
    return this.achats.lignesBudgetaires(u, exercice ? Number(exercice) : undefined);
  }

  @Post("lignes-budgetaires")
  enregistrerLigne(@Body() dto: Record<string, unknown>, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.enregistrerLigne(u, dto, adresse(req));
  }

  // ── Administration ──
  @Get("reglages")
  reglages(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.achats.reglages(u);
  }

  @Post("categories")
  creerCategorie(@Body() dto: { code?: string; libelle?: string; validationRhRequise?: boolean }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.creerCategorie(u, dto, adresse(req));
  }

  @Put("categories/:id")
  modifierCategorie(@Param("id") id: string, @Body() dto: { validationRhRequise?: boolean; actif?: boolean; libelle?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.modifierCategorie(u, id, dto, adresse(req));
  }

  @Get("habilitations")
  habilitations(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.achats.listerHabilitations(u);
  }

  @Post("habilitations")
  ajouterHabilitation(@Body() dto: { userId?: string; role?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.ajouterHabilitation(u, dto, adresse(req));
  }

  @Delete("habilitations/:id")
  retirerHabilitation(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.achats.retirerHabilitation(u, id, adresse(req));
  }

  @Get("journal")
  journal(@UtilisateurCourant() u: UtilisateurAuth, @Query("limite") limite?: string) {
    return this.achats.journal(u, limite ? Number(limite) : undefined);
  }
}
