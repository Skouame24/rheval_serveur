// ============================================================
// test/unit/absences.test.ts — règles sensibles d'Absences & Missions
// Lancer : npm test   (moteur de test intégré à Node, sans base de données)
// ============================================================

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { CircuitService } from "../../src/modules/demandes-rh/validations/circuit.service";
import { ValidationsService } from "../../src/modules/demandes-rh/validations/validations.service";
import { calculerNombreJoursOuvres, joursFeriesDeLAnnee } from "../../src/modules/demandes-rh/utils/date-calcul.util";
import { DocumentsService } from "../../src/modules/demandes-rh/documents/documents.service";
import { JoursFeriesService } from "../../src/modules/demandes-rh/jours-feries/jours-feries.service";
import { SoldesService } from "../../src/modules/demandes-rh/soldes/soldes.service";

const type = (o: Record<string, unknown> = {}) => ({
  libelle: "Congé annuel",
  categorie: "CONGE",
  workflowN1: true,
  workflowDrh: true,
  workflowDg: true,
  seuilDgJours: 0,
  ...o,
});
const demande = (o: Record<string, unknown> = {}, t: Record<string, unknown> = {}) => ({
  salarieId: "sal",
  salarieNom: "Aminata",
  managerId: "mgr",
  nombreJours: 5,
  typeDemande: type(t),
  ...o,
});

const comptes = [
  { id_microsoft: "rh1", role: "RH", poste: "Chargée RH", email: "rh1@a.net" },
  { id_microsoft: "rh2", role: "DRH", poste: "DRH", email: "rh2@a.net" },
  { id_microsoft: "dir", role: "N2", poste: "Directeur des Opérations", email: "dir@a.net" },
  { id_microsoft: "dg", role: "N2", poste: "Directeur Général", email: "dg@a.net" },
];
const prismaShared = {
  utilisateurs_cache: {
    findMany: async ({ where }: { where?: { role?: { in: string[] } } } = {}) =>
      where?.role ? comptes.filter((c) => where.role!.in.includes(c.role)) : comptes,
  },
};

function circuit(notifications: unknown[] = []) {
  return new CircuitService(
    prismaShared as never,
    { createNotification: async (n: unknown) => notifications.push(n) } as never,
  );
}

test("circuit : le N+1 en premier, ou la RH si le salarié n'a pas de responsable", () => {
  const c = circuit();
  assert.equal(c.etapeSuivante(demande(), 1).statut, "EN_ATTENTE_N1");
  assert.equal(c.etapeSuivante(demande({ managerId: null }), 1).statut, "EN_ATTENTE_DRH");
});

test("circuit : seuil de la Direction Générale respecté", () => {
  const c = circuit();
  assert.equal(c.etapeSuivante(demande({ nombreJours: 2 }, { seuilDgJours: 3 }), 3).statut, "APPROUVEE");
  assert.equal(c.etapeSuivante(demande({ nombreJours: 5 }, { seuilDgJours: 3 }), 3).statut, "EN_ATTENTE_DG");
});

test("circuit : toute l'équipe RH est prévenue, et seul le DG à l'étape Direction", async () => {
  const notifs: Array<{ userId: string; type: string }> = [];
  const c = circuit(notifs);
  await c.notifierEtape(demande() as never, "EN_ATTENTE_DRH" as never);
  assert.deepEqual(notifs.filter((n) => n.type === "ACTION").map((n) => n.userId).sort(), ["rh1", "rh2"]);
  notifs.length = 0;
  await c.notifierEtape(demande() as never, "EN_ATTENTE_DG" as never);
  assert.deepEqual(notifs.filter((n) => n.type === "ACTION").map((n) => n.userId), ["dg"]);
});

test("validation DG refusée à un directeur qui n'est pas la Direction Générale", async () => {
  const v = new ValidationsService(
    { demandes_rh: { findUnique: async () => ({ statut: "EN_ATTENTE_DG" }) } } as never,
    prismaShared as never, {} as never, {} as never, {} as never, {} as never, circuit(),
  );
  await assert.rejects(() => v.validerDG("x", "dir", { decision: "APPROUVE" } as never, false), { status: 403 });
});

test("jours fériés : Pâques, Ascension et Pentecôte calculés chaque année", () => {
  const f2027 = joursFeriesDeLAnnee(2027);
  for (const d of ["2027-03-29", "2027-05-06", "2027-05-17", "2027-08-07", "2027-12-25"]) assert.ok(f2027.has(d), d);
  assert.ok(joursFeriesDeLAnnee(2028).has("2028-04-17"));
});

test("décompte : week-ends, jours fériés calculés et jours saisis exclus", () => {
  assert.equal(calculerNombreJoursOuvres(new Date(2027, 2, 29), new Date(2027, 3, 2)), 4);
  assert.equal(calculerNombreJoursOuvres(new Date(2027, 2, 8), new Date(2027, 2, 12), false, false, new Set(["2027-03-10"])), 4);
  assert.equal(calculerNombreJoursOuvres(new Date(2027, 2, 8), new Date(2027, 2, 12), true, true), 4);
});

test("numérotation : par année, à la suite du dernier, préfixe selon le document", async () => {
  const lignes = [{ numeroDemande: "AGY-DEM-2027-00007", numeroTitre: "AGY-ODM-2027-00002" }];
  const docs = new DocumentsService({
    demandes_rh: {
      findFirst: async ({ where }: { where: Record<string, { startsWith: string }> }) => {
        const [champ, cond] = Object.entries(where)[0];
        return (
          lignes
            .filter((l) => (l[champ as keyof typeof l] || "").startsWith(cond.startsWith))
            .sort((a, b) => b[champ as keyof typeof b].localeCompare(a[champ as keyof typeof a]))[0] ?? null
        );
      },
    },
  } as never);
  assert.equal(await docs.genererNumeroDemande(2027), "AGY-DEM-2027-00008");
  assert.equal(await docs.genererNumeroDemande(2028), "AGY-DEM-2028-00001");
  assert.equal(await docs.genererNumeroTitre(2027, "ORDRE_MISSION", "MISSION"), "AGY-ODM-2027-00003");
  assert.equal(await docs.genererNumeroTitre(2027, "INTERVENTION_TERRAIN", "MISSION"), "AGY-INT-2027-00001");
  assert.equal(await docs.genererNumeroTitre(2027, "CONGE_ANNUEL", "CONGE"), "AGY-PERM-2027-00001");
});

test("jours fériés saisis : date déjà fériée et doublon refusés", async () => {
  const lignes: Array<{ id: string; date: Date; libelle: string }> = [];
  const s = new JoursFeriesService({
    jours_feries: {
      findMany: async () => lignes,
      findUnique: async ({ where }: { where: { date?: Date } }) => lignes.find((l) => +l.date === +where.date!) ?? null,
      create: async ({ data }: { data: { date: Date; libelle: string } }) => {
        const l = { id: `j${lignes.length}`, ...data };
        lignes.push(l);
        return l;
      },
    },
  } as never);
  await assert.rejects(() => s.ajouter({ date: "2027-12-25", libelle: "Test" }), /Noël/);
  await s.ajouter({ date: "2027-03-10", libelle: "Aïd el-Fitr" }, "Fatim");
  await assert.rejects(() => s.ajouter({ date: "2027-03-10", libelle: "Doublon" }));
});

test("soldes : import Excel (en-tête ignorée, virgule décimale, e-mail inconnu signalé)", async () => {
  const soldes: Array<Record<string, unknown>> = [];
  const historique: unknown[] = [];
  const s = new SoldesService(
    {
      soldes_conges: {
        findUnique: async () => null,
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          soldes.push(create);
          return { ...create, reliquatN1: create.reliquatN1 ?? 0 };
        },
      },
      historique_soldes: { create: async ({ data }: { data: unknown }) => historique.push(data) },
    } as never,
    { utilisateurs_cache: { findMany: async () => [{ id_microsoft: "A", email: "aminata@agilly.net" }] } } as never,
  );
  const r = await s.importer("E-mail;Acquis;Reliquat\naminata@agilly.net;26;3,5\ninconnu@agilly.net;20", "Fatim", 2027);
  assert.equal(r.importes, 1);
  assert.deepEqual(r.inconnus, ["inconnu@agilly.net"]);
  assert.equal(soldes[0].reliquatN1, 3.5);
  assert.equal(historique.length, 1);
});

test("récupérations : demande refusée au-delà des jours crédités", async () => {
  const s = new SoldesService(
    {
      credits_recuperation: { aggregate: async () => ({ _sum: { jours: 1.5 } }) },
      demandes_rh: { findMany: async () => [{ nombreJours: 1 }], findUnique: async () => null },
    } as never,
    {} as never,
  );
  await s.verifierRecuperation("A", 0.5, 2027);
  await assert.rejects(() => s.verifierRecuperation("A", 1, 2027), /insuffisants/);
});
