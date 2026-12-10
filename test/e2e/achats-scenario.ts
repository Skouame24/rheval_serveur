// ============================================================
// test/e2e/achats-scenario.ts — scénario MacBook (§ 4.3) et variantes,
// sur une VRAIE base (branche Neon jetable), avec le vrai service.
// L'annuaire et les notifications sont simulés (personnes fictives).
//
// Lancer :  DATABASE_ACHATS_URL="…&schema=achats" \
//           node --require ts-node/register/transpile-only test/e2e/achats-scenario.ts
// Ne jamais viser la base de démo ou de production : le scénario écrit
// des demandes et des lignes budgétaires de test.
// ============================================================

import * as assert from "node:assert/strict";
import { PrismaAchatsService } from "../../src/prisma-achats/prisma-achats.service";
import { AchatsAccesService, type RoleAchats } from "../../src/modules/achats/achats-acces.service";
import { AchatsEvenementsService } from "../../src/modules/achats/achats-evenements.service";
import { AchatsService, type FichierRecu } from "../../src/modules/achats/achats.service";
import type { UtilisateurAuth } from "../../src/common/auth/auth.constants";

const PERSONNES: Record<string, { nom: string; roles: RoleAchats[]; chef?: string }> = {
  dir: { nom: "Directeur (fictif)", roles: [], chef: "dg" },
  dg: { nom: "N+1 du directeur (fictif)", roles: [] },
  rh: { nom: "RH (fictif)", roles: ["RH"] },
  ach: { nom: "Acheteur (fictif)", roles: ["ACHATS"] },
  achfin: { nom: "Acheteur et Finance (fictif)", roles: ["ACHATS", "FINANCE"] },
  fin: { nom: "Finance (fictif)", roles: ["FINANCE"] },
  adm: { nom: "Admin (fictif)", roles: ["ADMIN_ACHATS"] },
};
const moi = (id: string): UtilisateurAuth => ({ id: `e2e-${id}`, email: `${id}@exemple.invalid`, role: "SALARIE", nom: PERSONNES[id].nom });
const cle = (uid: string) => uid.replace(/^e2e-/, "");

class AnnuaireSimule extends AchatsAccesService {
  async roles(u: UtilisateurAuth) {
    return PERSONNES[cle(u.id)]?.roles ?? [];
  }
  async superieurDe(userId: string) {
    const c = PERSONNES[cle(userId)]?.chef;
    return c ? { id: `e2e-${c}`, nom: PERSONNES[c].nom } : null;
  }
  async estResponsable(userId: string) {
    return Object.values(PERSONNES).some((p) => p.chef === cle(userId));
  }
  async fiche(userId: string) {
    const p = PERSONNES[cle(userId)];
    return p ? { nom: p.nom, departement: "Test", poste: null } : null;
  }
  async porteurs() {
    return [];
  }
}

const pdf = (nom: string): FichierRecu => {
  const buffer = Buffer.from("%PDF-1.4\n% document de test\n%%EOF");
  return { originalname: nom, mimetype: "application/pdf", size: buffer.length, buffer };
};

async function rejet(p: Promise<unknown>, motif: RegExp) {
  await assert.rejects(p, (e: Error) => motif.test(e.message));
}

(async () => {
  if (!/[?&]schema=achats(&|$)/.test(process.env.DATABASE_ACHATS_URL ?? "")) throw new Error("DATABASE_ACHATS_URL (branche de test) manquante");
  const prisma = new PrismaAchatsService();
  await prisma.onModuleInit();
  assert.ok(prisma.disponible, "connexion");
  const acces = new AnnuaireSimule(prisma, {} as never);
  const evenements = { publier: async () => undefined, notifierEtape: async () => undefined } as unknown as AchatsEvenementsService;
  const s = new AchatsService(prisma, acces, evenements);
  const [dir, dg, rh, ach, achfin, fin, adm] = ["dir", "dg", "rh", "ach", "achfin", "fin", "adm"].map(moi);
  const ok = (t: string) => console.log("✔", t);

  const cats = await s.categories();
  const info = cats.find((c) => c.code === "INFORMATIQUE")!;
  const mobilier = cats.find((c) => c.code === "MOBILIER")!;
  const exercice = new Date().getFullYear();
  const ligne = await s.enregistrerLigne(fin, { code: `E2E-${Date.now() % 100000}`, libelle: "Investissement informatique (test)", exercice, dotation: "6 400 000" });
  ok("ligne budgétaire créée par la Finance");

  // ── Scénario MacBook ──
  const { id } = await s.creer(dir, { justification: "Montage des présentations clients", urgence: "NORMALE", lignes: [{ categorieId: info.id, designation: "MacBook Pro", quantite: 1 }] });
  await rejet(s.decider(id, dg, { decision: "VALIDE" }), /introuvable/); // un brouillon reste privé
  const env = await s.soumettre(id, dir);
  assert.match(env.numero!, /^DA-\d{4}-\d{5}$/);
  assert.equal(env.statut, "EN_VALIDATION_N1");
  ok(`envoyée ${env.numero} → Validation N+1 (${env.prochainActeur})`);

  await rejet(s.decider(id, dir, { decision: "VALIDE" }), /propre demande/);
  await rejet(s.decider(id, rh, { decision: "VALIDE" }), /N\+1/);
  await rejet(s.decider(id, dg, { decision: "RETOUR", motif: "court" }), /motif est obligatoire/);
  assert.equal((await s.decider(id, dg, { decision: "VALIDE" })).statut, "EN_VALIDATION_RH");
  assert.equal((await s.decider(id, rh, { decision: "VALIDE" })).statut, "EN_CHIFFRAGE");
  ok("N+1 puis RH valident ; demandeur, mauvais valideur et motif trop court refusés");

  const vueDemandeur = await s.detail(id, dir);
  assert.equal(vueDemandeur.chiffrage, null);
  await rejet(s.chiffrer(id, achfin, { montant: "1 800 000", fournisseur: "Fournisseur A" }, [], undefined), /Joignez le devis/);
  assert.equal((await s.chiffrer(id, achfin, { montant: "1 800 000", fournisseur: "Fournisseur A" }, [pdf("devis.pdf")])).statut, "EN_VALIDATION_FINANCE");
  const avantBudget = await s.detail(id, dir);
  assert.equal(avantBudget.montantRetenu, null, "le demandeur ne voit pas le prix avant validation du budget");
  assert.equal((await s.lister(dir, "mes")).find((x) => x.id === id)?.montantRetenu, null);
  ok("chiffrage 1 800 000 FCFA + devis → Validation Finance ; sans devis refusé");

  await rejet(s.deciderFinance(id, ach, { decision: "VALIDE", ligneId: ligne.id }), /réservée/);
  await rejet(s.deciderFinance(id, achfin, { decision: "VALIDE", ligneId: ligne.id }), /saisi le chiffrage/);
  const engagee = await s.deciderFinance(id, fin, { decision: "VALIDE", ligneId: ligne.id });
  assert.equal(engagee.statut, "APPROUVEE");
  const apres = (await s.lignesBudgetaires(fin, exercice)).find((l) => l.id === ligne.id)!;
  assert.equal(apres.consomme, 1_800_000);
  assert.equal(apres.disponible, 4_600_000);
  ok("Finance engage : consommé 1 800 000, disponible 4 600 000 ; l'acheteur ne peut pas valider le budget");

  await rejet(s.emettreBonCommande(id, ach, { montant: "1 900 000" }), /dépasse le montant validé/);
  const bc = await s.emettreBonCommande(id, ach, {});
  assert.match(bc.numero, /^BC-\d{4}-\d{4}$/);
  await rejet(s.emettreBonCommande(id, ach, {}), /pas possible/);
  ok(`bon de commande ${bc.numero} (hors tolérance refusé, pas de double émission)`);

  assert.equal((await s.receptionner(id, ach, { conformite: "NON_CONFORME", commentaire: "Écran rayé" }, pdf("bl1.pdf"))).statut, "COMMANDEE");
  assert.equal((await s.receptionner(id, ach, { conformite: "CONFORME" }, pdf("bl2.pdf"))).statut, "RECEPTIONNEE");
  assert.equal((await s.remettre(id, ach, {})).statut, "LIVREE");
  const fini = await s.detail(id, dir);
  assert.deepEqual(fini.suivi.map((e: { etat: string }) => e.etat), ["FAITE", "FAITE", "FAITE", "FAITE", "FAITE", "NON_REQUISE", "FAITE", "FAITE", "FAITE"]);
  assert.equal(fini.chiffrage?.montantTtc, 1_800_000);
  ok("réception non conforme puis conforme, remise → LIVREE ; frise complète, prix visible du demandeur");

  // ── Variante : retour prix de la Finance ──
  const v1 = await s.creer(dir, { justification: "Écran pour la salle de réunion", lignes: [{ categorieId: mobilier.id, designation: "Écran 55 pouces", quantite: 1 }] });
  await s.soumettre(v1.id, dir);
  await s.decider(v1.id, dg, { decision: "VALIDE" });
  await s.decider(v1.id, rh, { decision: "VALIDE" });
  await s.chiffrer(v1.id, ach, { montant: "9 000 000", fournisseur: "Fournisseur B" }, [pdf("d.pdf")]);
  await rejet(s.deciderFinance(v1.id, fin, { decision: "VALIDE", ligneId: ligne.id }), /Budget insuffisant/);
  await rejet(s.deciderFinance(v1.id, fin, { decision: "RETOUR", motif: "Budget insuffisant, proposer une alternative" }), /prix|besoin/);
  assert.equal((await s.deciderFinance(v1.id, fin, { decision: "RETOUR", cibleRetour: "ACHATS", motif: "Budget insuffisant, proposer une alternative" })).statut, "EN_CHIFFRAGE");
  await s.chiffrer(v1.id, ach, { montant: "1 500 000", fournisseur: "Fournisseur C", alternative: "true", commentaire: "Modèle 43 pouces" }, [pdf("d2.pdf")]);
  assert.equal((await s.deciderFinance(v1.id, fin, { decision: "VALIDE", ligneId: ligne.id })).statut, "APPROUVEE");
  ok("budget insuffisant refusé atomiquement ; retour prix → nouveau chiffrage (alternative) → engagé");

  // ── Variante : retour N+1 puis correction ; rejet RH ──
  const v2 = await s.creer(dir, { justification: "Fauteuil ergonomique", lignes: [{ categorieId: mobilier.id, designation: "Fauteuil", quantite: 1 }] });
  await s.soumettre(v2.id, dir);
  assert.equal((await s.decider(v2.id, dg, { decision: "RETOUR", motif: "Préciser le modèle souhaité" })).statut, "RETOURNEE");
  const corr = await s.detail(v2.id, dir);
  assert.equal(corr.motifEnCours?.motif, "Préciser le modèle souhaité");
  await s.modifier(v2.id, dir, { justification: "Fauteuil ergonomique, dos fragile", lignes: [{ categorieId: mobilier.id, designation: "Fauteuil ergonomique", quantite: 1 }] });
  assert.equal((await s.soumettre(v2.id, dir)).statut, "EN_VALIDATION_N1");
  await s.decider(v2.id, dg, { decision: "VALIDE" });
  assert.equal((await s.decider(v2.id, rh, { decision: "REJET", motif: "Dotation déjà attribuée cette année" })).statut, "REJETEE");
  await rejet(s.soumettre(v2.id, dir), /brouillon ou à corriger/);
  ok("retour N+1 avec motif, correction et renvoi (repart du N+1), rejet RH définitif");

  // ── Variante : RH non requise ; annulation ──
  await s.modifierCategorie(adm, mobilier.id, { validationRhRequise: false });
  const v3 = await s.creer(dir, { justification: "Armoire de rangement", lignes: [{ categorieId: mobilier.id, designation: "Armoire", quantite: 2 }] });
  await s.soumettre(v3.id, dir);
  assert.equal((await s.decider(v3.id, dg, { decision: "VALIDE" })).statut, "EN_CHIFFRAGE");
  await s.modifierCategorie(adm, mobilier.id, { validationRhRequise: true });
  const v4 = await s.creer(dir, { justification: "Brouillon abandonné", lignes: [{ categorieId: info.id, designation: "Souris", quantite: 1 }] });
  assert.equal((await s.annuler(v4.id, dir)).statut, "ANNULEE");
  ok("catégorie sans RH : étape sautée ; brouillon annulé");

  // ── Contrôles transverses ──
  await rejet(s.detail(v4.id, rh), /introuvable/);
  const aTraiterRh = await s.lister(rh, "a-traiter");
  assert.ok(aTraiterRh.every((d: { statut: string }) => d.statut === "EN_VALIDATION_RH"));
  await rejet(
    prisma.$executeRawUnsafe(`UPDATE "journal_audit" SET "action" = 'x' WHERE "objetId" = '${id}'`),
    /ajout seul/,
  );
  const traces = await prisma.journal_audit.count({ where: { objetId: id } });
  assert.ok(traces >= 9, `audit : ${traces} traces`);
  ok(`journal d'audit : ${traces} traces pour la demande MacBook, modification refusée par la base`);

  await prisma.onModuleDestroy();
  console.log("\nScénario complet : OK");
})().catch((e) => {
  console.error("✖", e);
  process.exit(1);
});
