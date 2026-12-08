// ============================================================
// modules/caisse/caisse.controller.ts — routes /caisse
// Identité : toujours celle du jeton vérifié par le garde global.
// Autorisations : contrôlées dans CaisseService (rôle + étape).
// ============================================================

import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { UtilisateurCourant } from "../../common/auth/auth.decorators";
import type { UtilisateurAuth } from "../../common/auth/auth.constants";
import { CaisseService, type FichierRecu, type SaisieDemande } from "./caisse.service";

const LIMITE_FICHIER = { limits: { fileSize: 5 * 1024 * 1024, files: 1 } };

/** Adresse pour le journal d'audit : celle transmise par le portail, puis celle de la connexion */
function adresse(req: Request): string {
  const transmise = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return [transmise, req.ip].filter(Boolean).join(" via ").slice(0, 120);
}

@Controller("caisse")
export class CaisseController {
  constructor(private readonly caisse: CaisseService) {}

  @Get("moi")
  moi(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.moi(u);
  }

  // ── Demandes ──
  @Get("demandes")
  lister(@UtilisateurCourant() u: UtilisateurAuth, @Query("vue") vue = "mes") {
    return this.caisse.lister(u, vue);
  }

  @Get("demandes/:id")
  detail(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.detail(id, u);
  }

  @Post("demandes")
  creer(@Body() dto: SaisieDemande, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.creer(u, dto, adresse(req));
  }

  @Put("demandes/:id")
  modifier(@Param("id") id: string, @Body() dto: SaisieDemande, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.modifier(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/justificatifs")
  @UseInterceptors(FileInterceptor("fichier", LIMITE_FICHIER))
  joindre(@Param("id") id: string, @UploadedFile() f: FichierRecu, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.ajouterJustificatif(id, u, f, adresse(req));
  }

  @Delete("demandes/:id/justificatifs/:fid")
  retirer(@Param("id") id: string, @Param("fid") fid: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.retirerJustificatif(id, fid, u, adresse(req));
  }

  @Get("fichiers/:fid")
  async fichier(@Param("fid") fid: string, @UtilisateurCourant() u: UtilisateurAuth, @Res() res: Response) {
    const f = await this.caisse.lireFichier(fid, u);
    res.setHeader("Content-Type", f.mimeType);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(f.nomFichier)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(Buffer.from(f.contenu as Uint8Array));
  }

  @Post("demandes/:id/soumettre")
  soumettre(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.soumettre(id, u, adresse(req));
  }

  @Post("demandes/:id/decision")
  decider(@Param("id") id: string, @Body() dto: { decision?: string; motif?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.decider(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/annuler")
  annuler(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.annuler(id, u, adresse(req));
  }

  @Post("demandes/:id/editer-piece")
  editerPiece(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.editerPiece(id, u, adresse(req));
  }

  @Post("demandes/:id/decaisser")
  decaisser(@Param("id") id: string, @Body() dto: { caisseId?: string; beneficiaire?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.decaisser(id, u, dto, adresse(req));
  }

  @Post("demandes/:id/bon")
  @UseInterceptors(FileInterceptor("fichier", LIMITE_FICHIER))
  archiverBon(@Param("id") id: string, @UploadedFile() f: FichierRecu, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.archiverBon(id, u, f, adresse(req));
  }

  @Post("demandes/:id/comptabiliser")
  comptabiliser(@Param("id") id: string, @Body() dto: { compte?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.comptabiliser(id, u, dto, adresse(req));
  }

  @Get("export/ecritures")
  async exporter(@UtilisateurCourant() u: UtilisateurAuth, @Res() res: Response, @Query("du") du?: string, @Query("au") au?: string) {
    const csv = await this.caisse.exporterEcritures(u, du, au);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ecritures-caisse-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }

  // ── Caisses ──
  @Get("caisses")
  caisses(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.listerCaisses(u);
  }

  @Post("caisses")
  creerCaisse(@Body() dto: { libelle?: string; plafond?: unknown }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.creerCaisse(u, dto, adresse(req));
  }

  @Post("caisses/:id/approvisionner")
  approvisionner(@Param("id") id: string, @Body() dto: { montant?: unknown; libelle?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.approvisionner(id, u, dto, adresse(req));
  }

  @Get("caisses/:id/mouvements")
  mouvements(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.mouvements(id, u);
  }

  // ── Paramétrage ──
  @Get("habilitations")
  habilitations(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.listerHabilitations(u);
  }

  @Post("habilitations")
  ajouterHabilitation(@Body() dto: { userId?: string; role?: string }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.ajouterHabilitation(u, dto, adresse(req));
  }

  @Delete("habilitations/:id")
  retirerHabilitation(@Param("id") id: string, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.retirerHabilitation(u, id, adresse(req));
  }

  @Get("annuaire")
  annuaire(@UtilisateurCourant() u: UtilisateurAuth, @Query("q") q = "") {
    return this.caisse.annuaire(u, q);
  }

  @Get("circuits")
  circuits(@UtilisateurCourant() u: UtilisateurAuth) {
    return this.caisse.listerCircuits(u);
  }

  @Put("circuits/:type")
  modifierCircuit(@Param("type") type: string, @Body() dto: { regleRefus?: string; roleAval?: string; etapes?: unknown; justificatifsObligatoires?: boolean }, @UtilisateurCourant() u: UtilisateurAuth, @Req() req: Request) {
    return this.caisse.modifierCircuit(u, type, dto, adresse(req));
  }

  @Get("journal")
  journal(@UtilisateurCourant() u: UtilisateurAuth, @Query("limite") limite = "200") {
    return this.caisse.journal(u, Number(limite) || 200);
  }
}
