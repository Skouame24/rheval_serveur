// ============================================================
// test/unit/caisse.test.ts — règles du circuit des pièces de caisse
// Lancer : npm test   (sans base de données)
// ============================================================

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  STATUTS,
  apresAccord,
  apresRefus,
  circuitValide,
  estAnnulable,
  etapesRequises,
  lireMontant,
  premiereEtape,
  type CircuitFige,
} from "../../src/modules/caisse/caisse.workflow";
import { CaisseService } from "../../src/modules/caisse/caisse.service";

const ETAPES = [
  { ordre: 1, role: "SUPERIEUR" as const },
  { ordre: 2, role: "TRESORIER" as const },
  { ordre: 3, role: "DFC" as const },
  { ordre: 4, role: "DG" as const },
];
const AVANCE: CircuitFige = { typeDemande: "AVANCE", regleRefus: "RETOUR_DEMANDEUR", roleAval: "CAISSIER", etapes: ETAPES };
const DEPENSE: CircuitFige = { typeDemande: "DEPENSE", regleRefus: "RETOUR_ETAPE_PRECEDENTE", roleAval: "COMPTABLE", etapes: ETAPES };

test("circuit complet : Supérieur → Trésorerie → DFC → DG → approuvée", () => {
  const r = etapesRequises(AVANCE, 50_000, true);
  assert.deepEqual(premiereEtape(r), { statut: STATUTS.EN_VALIDATION_SUPERIEUR, etape: 1 });
  assert.deepEqual(apresAccord(r, 1), { statut: STATUTS.EN_VALIDATION_TRESORERIE, etape: 2 });
  assert.deepEqual(apresAccord(r, 2), { statut: STATUTS.EN_VALIDATION_DFC, etape: 3 });
  assert.deepEqual(apresAccord(r, 3), { statut: STATUTS.EN_VALIDATION_DG, etape: 4 });
  assert.deepEqual(apresAccord(r, 4), { statut: STATUTS.APPROUVEE, etape: 0 });
});

test("avance : tout refus renvoie au demandeur, quel que soit le niveau", () => {
  const r = etapesRequises(AVANCE, 50_000, true);
  for (const ordre of [1, 2, 3, 4]) {
    assert.deepEqual(apresRefus(r, ordre, AVANCE.regleRefus), { statut: STATUTS.RETOURNEE, etape: 0 });
  }
});

test("dépense : un refus renvoie à l'étape de validation précédente", () => {
  const r = etapesRequises(DEPENSE, 50_000, true);
  assert.deepEqual(apresRefus(r, 2, DEPENSE.regleRefus), { statut: STATUTS.EN_VALIDATION_SUPERIEUR, etape: 1 });
  assert.deepEqual(apresRefus(r, 3, DEPENSE.regleRefus), { statut: STATUTS.EN_VALIDATION_TRESORERIE, etape: 2 });
  assert.deepEqual(apresRefus(r, 4, DEPENSE.regleRefus), { statut: STATUTS.EN_VALIDATION_DFC, etape: 3 });
});

test("dépense : refus du Supérieur → retour au demandeur (hypothèse en attente de la DFC)", () => {
  const r = etapesRequises(DEPENSE, 50_000, true);
  assert.deepEqual(apresRefus(r, 1, DEPENSE.regleRefus), { statut: STATUTS.RETOURNEE, etape: 0 });
});

test("sans supérieur connu, la demande part directement à la Trésorerie", () => {
  const r = etapesRequises(DEPENSE, 50_000, false);
  assert.deepEqual(premiereEtape(r), { statut: STATUTS.EN_VALIDATION_TRESORERIE, etape: 2 });
  // et un refus de la Trésorerie revient alors au demandeur
  assert.deepEqual(apresRefus(r, 2, DEPENSE.regleRefus), { statut: STATUTS.RETOURNEE, etape: 0 });
});

test("seuil : l'étape DG ne s'applique qu'au-delà du seuil paramétré", () => {
  const avecSeuil: CircuitFige = { ...DEPENSE, etapes: ETAPES.map((e) => (e.role === "DG" ? { ...e, seuilMin: 100_000 } : e)) };
  assert.deepEqual(apresAccord(etapesRequises(avecSeuil, 100_000, true), 3), { statut: STATUTS.APPROUVEE, etape: 0 });
  assert.deepEqual(apresAccord(etapesRequises(avecSeuil, 100_001, true), 3), { statut: STATUTS.EN_VALIDATION_DG, etape: 4 });
});

test("montants : entiers FCFA strictement positifs, espaces tolérés", () => {
  assert.equal(lireMontant("150 000"), 150000);
  assert.equal(lireMontant(25000), 25000);
  assert.equal(lireMontant("0"), null);
  assert.equal(lireMontant("-5"), null);
  assert.equal(lireMontant("12.5"), null);
  assert.equal(lireMontant("abc"), null);
});

test("annulation impossible une fois la pièce éditée", () => {
  assert.equal(estAnnulable(STATUTS.EN_VALIDATION_DG), true);
  assert.equal(estAnnulable(STATUTS.APPROUVEE), true);
  assert.equal(estAnnulable(STATUTS.PIECE_EDITEE), false);
  assert.equal(estAnnulable(STATUTS.FONDS_DECAISSES), false);
});

test("paramétrage : un circuit incohérent est refusé", () => {
  assert.equal(circuitValide({ regleRefus: "RETOUR_DEMANDEUR", roleAval: "CAISSIER", etapes: ETAPES }), null);
  assert.ok(circuitValide({ regleRefus: "AUTRE", roleAval: "CAISSIER", etapes: ETAPES }));
  assert.ok(circuitValide({ regleRefus: "RETOUR_DEMANDEUR", roleAval: "CAISSIER", etapes: [] }));
  assert.ok(circuitValide({ regleRefus: "RETOUR_DEMANDEUR", roleAval: "CAISSIER", etapes: [...ETAPES, { ordre: 5, role: "DG" }] }));
});

// ── Autorisations (contrôle serveur) ──
const service = new CaisseService({} as never, {} as never, {} as never) as unknown as {
  refusDecision: (d: unknown, u: unknown, roles: string[]) => string | null;
};
const demande = (o: Record<string, unknown> = {}) => ({
  demandeurId: "dem",
  superieurId: "chef",
  statut: STATUTS.EN_VALIDATION_TRESORERIE,
  circuit: DEPENSE,
  etapeCourante: 2,
  validations: [] as Array<{ valideurId: string; decision: string; ordre: number; createdAt: Date }>,
  soumiseLe: new Date("2026-12-01"),
  ...o,
});

test("seul le valideur attendu à l'étape peut décider", () => {
  assert.equal(service.refusDecision(demande(), { id: "tres" }, ["TRESORIER"]), null);
  assert.ok(service.refusDecision(demande(), { id: "x" }, ["DFC"]));
  assert.ok(service.refusDecision(demande(), { id: "chef" }, []));
  assert.equal(service.refusDecision(demande({ statut: STATUTS.EN_VALIDATION_SUPERIEUR, etapeCourante: 1 }), { id: "chef" }, []), null);
});

test("un demandeur ne valide jamais sa propre demande", () => {
  assert.ok(service.refusDecision(demande({ demandeurId: "tres" }), { id: "tres" }, ["TRESORIER"]));
});

test("avance : une personne qui occupe deux niveaux valide à chacun (pas de blocage)", () => {
  // ex. demande du Trésorier dont le N+1 est la DFC : la DFC valide comme supérieur, puis comme DFC
  const d = demande({
    circuit: AVANCE,
    statut: STATUTS.EN_VALIDATION_DFC,
    etapeCourante: 3,
    validations: [{ valideurId: "dfc", decision: "OK", ordre: 1, createdAt: new Date("2026-12-02") }],
  });
  assert.equal(service.refusDecision(d, { id: "dfc" }, ["DFC"]), null);
});

test("avance : le schéma DFC est suivi à la lettre (9 étapes, refus → demandeur)", () => {
  const r = etapesRequises(AVANCE, 10_000, true);
  assert.deepEqual(r.map((e) => e.role), ["SUPERIEUR", "TRESORIER", "DFC", "DG"]);
  assert.equal(AVANCE.roleAval, "CAISSIER");
  for (const e of r) assert.equal(apresRefus(r, e.ordre, AVANCE.regleRefus).statut, STATUTS.RETOURNEE);
});

test("pièce de caisse : PDF produit pour l'archivage", async () => {
  const { genererPiecePdf, montantEnLettres } = await import("../../src/modules/caisse/piece-pdf");
  const pdf = await genererPiecePdf({
    numero: "AGY-PC-2026-00001", reference: "AGY-CAI-2026-00001", type: "AVANCE", demandeurNom: "Test", beneficiaire: null,
    motif: "Motif d'essai", montant: 150000, editeLe: new Date(), editeurNom: "Caisse", validations: [],
  });
  assert.equal(pdf.subarray(0, 4).toString("latin1"), "%PDF");
  assert.equal(montantEnLettres(2380091), "deux millions trois cent quatre-vingt mille quatre-vingt-onze");
  assert.equal(montantEnLettres(200000), "deux cent mille");
});
