// ============================================================
// test/unit/achats-workflow.test.ts — moteur d'états des Demandes d'achat
// Scénario MacBook de la note (§ 4.3) et ses variantes.
// Lancer : npm test   (sans base de données)
// ============================================================

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  STATUTS,
  STATUTS_EN_COURS,
  TransitionInterdite,
  apresAccord,
  apresBonCommande,
  apresReception,
  apresRejet,
  apresRemise,
  apresRetour,
  apresRevisionChiffrage,
  apresSoumission,
  dansTolerance,
  estAnnulable,
  etapeParOrdre,
  etatEtape,
  lireMontant,
  motifValide,
  refusDecision,
  type EtapeFigee,
  type Position,
} from "../../src/modules/achats/achats.workflow";

/** Circuit par défaut, identique au script SQL d'installation */
const CIRCUIT: EtapeFigee[] = [
  { ordre: 1, code: "N1", role: "N1", statut: "EN_VALIDATION_N1", conditionRh: false, seuilMin: null },
  { ordre: 2, code: "RH", role: "RH", statut: "EN_VALIDATION_RH", conditionRh: true, seuilMin: null },
  { ordre: 3, code: "CHIFFRAGE", role: "ACHATS", statut: "EN_CHIFFRAGE", conditionRh: false, seuilMin: null },
  { ordre: 4, code: "FINANCE", role: "FINANCE", statut: "EN_VALIDATION_FINANCE", conditionRh: false, seuilMin: null },
  { ordre: 5, code: "DG", role: "DG", statut: "EN_VALIDATION_DG", conditionRh: false, seuilMin: null },
];
const AVEC_SEUIL_DG = CIRCUIT.map((e) => (e.role === "DG" ? { ...e, seuilMin: 2_000_000n } : e));
const AVANT_CHIFFRAGE = { rhRequise: true, montant: null };
const MACBOOK = { rhRequise: true, montant: 1_800_000n };

test("scénario MacBook (§ 4.3) : du brouillon à la remise", () => {
  let p: Position = apresSoumission("BROUILLON", CIRCUIT, AVANT_CHIFFRAGE);
  assert.deepEqual(p, { statut: "EN_VALIDATION_N1", etapeCourante: 1 });
  p = apresAccord(p, CIRCUIT, AVANT_CHIFFRAGE); // DG (N+1) valide
  assert.equal(p.statut, "EN_VALIDATION_RH");
  p = apresAccord(p, CIRCUIT, AVANT_CHIFFRAGE); // RH valide
  assert.equal(p.statut, "EN_CHIFFRAGE");
  p = apresAccord(p, CIRCUIT, MACBOOK); // Achats saisissent 1 800 000 FCFA + devis
  assert.equal(p.statut, "EN_VALIDATION_FINANCE");
  p = apresAccord(p, CIRCUIT, MACBOOK); // Finance engage (pas de seuil DG retenu)
  assert.deepEqual(p, { statut: "APPROUVEE", etapeCourante: null });
  p = apresBonCommande(p);
  assert.equal(p.statut, "COMMANDEE");
  p = apresReception(p, true);
  assert.equal(p.statut, "RECEPTIONNEE");
  p = apresRemise(p);
  assert.equal(p.statut, "LIVREE");
});

test("RH sautée quand aucune catégorie ne l'exige (point 2)", () => {
  const ctx = { rhRequise: false, montant: null };
  const p = apresAccord(apresSoumission("BROUILLON", CIRCUIT, ctx), CIRCUIT, ctx);
  assert.equal(p.statut, "EN_CHIFFRAGE");
  assert.equal(etatEtape(CIRCUIT[1], p, CIRCUIT, ctx), "NON_REQUISE");
});

test("DG : jamais déclenchée sans seuil ; au-delà du seuil, après la Finance (point 3)", () => {
  const fin: Position = { statut: "EN_VALIDATION_FINANCE", etapeCourante: 4 };
  assert.equal(apresAccord(fin, CIRCUIT, { rhRequise: true, montant: 50_000_000n }).statut, "APPROUVEE");
  assert.equal(apresAccord(fin, AVEC_SEUIL_DG, MACBOOK).statut, "APPROUVEE");
  const dg = apresAccord(fin, AVEC_SEUIL_DG, { rhRequise: true, montant: 2_500_000n });
  assert.deepEqual(dg, { statut: "EN_VALIDATION_DG", etapeCourante: 5 });
  assert.equal(apresAccord(dg, AVEC_SEUIL_DG, { rhRequise: true, montant: 2_500_000n }).statut, "APPROUVEE");
});

test("retour N+1 ou RH : la demande revient au demandeur, puis repart du N+1", () => {
  for (const p of [
    { statut: "EN_VALIDATION_N1" as const, etapeCourante: 1 },
    { statut: "EN_VALIDATION_RH" as const, etapeCourante: 2 },
  ]) {
    const r = apresRetour(p, CIRCUIT, p.statut === "EN_VALIDATION_N1" ? "N1" : "RH", null);
    assert.deepEqual(r, { statut: "RETOURNEE", etapeCourante: null });
    assert.deepEqual(apresSoumission(r.statut, CIRCUIT, AVANT_CHIFFRAGE), { statut: "EN_VALIDATION_N1", etapeCourante: 1 });
  }
});

test("retour prix de la Finance : nouveau chiffrage, puis de nouveau la Finance (point 1)", () => {
  const fin: Position = { statut: "EN_VALIDATION_FINANCE", etapeCourante: 4 };
  const r = apresRetour(fin, CIRCUIT, "FINANCE", "ACHATS");
  assert.deepEqual(r, { statut: "EN_CHIFFRAGE", etapeCourante: 3 });
  assert.equal(apresAccord(r, CIRCUIT, { rhRequise: true, montant: 1_500_000n }).statut, "EN_VALIDATION_FINANCE");
});

test("retour besoin de la Finance : au demandeur ; sans choix de cible, refusé", () => {
  const fin: Position = { statut: "EN_VALIDATION_FINANCE", etapeCourante: 4 };
  assert.equal(apresRetour(fin, CIRCUIT, "FINANCE", "DEMANDEUR").statut, "RETOURNEE");
  assert.throws(() => apresRetour(fin, CIRCUIT, "FINANCE", null), TransitionInterdite);
});

test("rejet : définitif à toute étape de décision, jamais au chiffrage", () => {
  for (const s of ["EN_VALIDATION_N1", "EN_VALIDATION_RH", "EN_VALIDATION_FINANCE", "EN_VALIDATION_DG"] as const) {
    assert.equal(apresRejet({ statut: s, etapeCourante: 1 }).statut, "REJETEE");
  }
  assert.throws(() => apresRejet({ statut: "EN_CHIFFRAGE", etapeCourante: 3 }), TransitionInterdite);
  assert.throws(() => apresSoumission("REJETEE", CIRCUIT, AVANT_CHIFFRAGE), TransitionInterdite);
});

test("matrice : aucune transition hors des statuts prévus", () => {
  for (const s of STATUTS) {
    const p: Position = { statut: s, etapeCourante: STATUTS_EN_COURS.includes(s) ? 1 : null };
    const ok = (f: () => unknown) => { try { f(); return true; } catch (e) { assert.ok(e instanceof TransitionInterdite); return false; } };
    assert.equal(ok(() => apresSoumission(s, CIRCUIT, AVANT_CHIFFRAGE)), s === "BROUILLON" || s === "RETOURNEE", `soumettre depuis ${s}`);
    assert.equal(ok(() => apresAccord(p, CIRCUIT, MACBOOK)), STATUTS_EN_COURS.includes(s), `valider depuis ${s}`);
    assert.equal(ok(() => apresBonCommande(p)), s === "APPROUVEE", `BC depuis ${s}`);
    assert.equal(ok(() => apresReception(p, true)), s === "COMMANDEE", `réception depuis ${s}`);
    assert.equal(ok(() => apresRemise(p)), s === "RECEPTIONNEE", `remise depuis ${s}`);
    assert.equal(ok(() => apresRevisionChiffrage(p, CIRCUIT)), s === "APPROUVEE", `révision depuis ${s}`);
    assert.equal(estAnnulable(s), s === "BROUILLON" || s === "RETOURNEE", `annuler depuis ${s}`);
  }
});

test("réception non conforme : la demande reste commandée en attendant une nouvelle livraison", () => {
  const p: Position = { statut: "COMMANDEE", etapeCourante: null };
  assert.deepEqual(apresReception(p, false), p);
});

test("motif obligatoire pour retourner ou rejeter, longueur minimale paramétrée", () => {
  assert.equal(motifValide("VALIDE", "", 10), true);
  assert.equal(motifValide("RETOUR", "trop court", 15), false);
  assert.equal(motifValide("REJET", "   ", 1), false);
  assert.equal(motifValide("REJET", "Besoin déjà couvert par le stock", 10), true);
});

test("séparation des tâches et valideur attendu", () => {
  const d = { statut: "EN_VALIDATION_N1" as const, demandeurId: "dem", beneficiaireId: "dem", superieurId: "chef", acheteurId: null };
  const n1 = etapeParOrdre(CIRCUIT, 1);
  assert.equal(refusDecision(d, n1, { id: "chef", roles: [] }), null);
  assert.match(refusDecision(d, n1, { id: "dem", roles: ["RH"] })!, /propre demande/);
  assert.match(refusDecision(d, n1, { id: "autre", roles: ["RH", "FINANCE"] })!, /N\+1/);
  const pourAutrui = { ...d, beneficiaireId: "chef" };
  assert.match(refusDecision(pourAutrui, n1, { id: "chef", roles: [] })!, /bénéficiaire/);

  const rh = { ...d, statut: "EN_VALIDATION_RH" as const };
  assert.equal(refusDecision(rh, etapeParOrdre(CIRCUIT, 2), { id: "x", roles: ["RH"] }), null);
  assert.match(refusDecision(rh, etapeParOrdre(CIRCUIT, 2), { id: "x", roles: ["ACHATS"] })!, /réservée/);

  const fin = { ...d, statut: "EN_VALIDATION_FINANCE" as const, acheteurId: "ach" };
  assert.match(refusDecision(fin, etapeParOrdre(CIRCUIT, 4), { id: "ach", roles: ["FINANCE", "ACHATS"] })!, /chiffrage/);
  assert.equal(refusDecision(fin, etapeParOrdre(CIRCUIT, 4), { id: "fin", roles: ["FINANCE"] }), null);

  assert.match(refusDecision({ ...d, statut: "APPROUVEE" }, null, { id: "chef", roles: [] })!, /aucune décision/);
});

test("tolérance du bon de commande (entiers, sans flottant)", () => {
  assert.equal(dansTolerance(1_800_000n, 1_800_000n, 0), true);
  assert.equal(dansTolerance(1_800_001n, 1_800_000n, 0), false);
  assert.equal(dansTolerance(1_890_000n, 1_800_000n, 5), true);
  assert.equal(dansTolerance(1_890_001n, 1_800_000n, 5), false);
});

test("montants : entiers FCFA positifs, séparateurs tolérés", () => {
  assert.equal(lireMontant("1 800 000"), 1_800_000n);
  assert.equal(lireMontant("1.800.000"), 1_800_000n);
  assert.equal(lireMontant("1 800 000"), 1_800_000n);
  for (const v of ["0", "-5", "12,5", "abc", "", null, "1e6"]) assert.equal(lireMontant(v), null, String(v));
});

test("suivi : états des étapes pour la frise", () => {
  const p: Position = { statut: "EN_CHIFFRAGE", etapeCourante: 3 };
  const ctx = { rhRequise: false, montant: null };
  assert.deepEqual(
    CIRCUIT.map((e) => etatEtape(e, p, CIRCUIT, ctx)),
    ["FAITE", "NON_REQUISE", "EN_COURS", "A_VENIR", "NON_REQUISE"],
  );
  const livree: Position = { statut: "LIVREE", etapeCourante: null };
  assert.deepEqual(CIRCUIT.map((e) => etatEtape(e, livree, CIRCUIT, MACBOOK)), ["FAITE", "FAITE", "FAITE", "FAITE", "NON_REQUISE"]);
});
