// ============================================================
// test/unit/achats.test.ts — application Demandes d'achat
// Lancer : npm test   (sans base de données)
// ============================================================

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { ServiceUnavailableException } from "@nestjs/common";
import { PrismaAchatsService, configurationAchats } from "../../src/prisma-achats/prisma-achats.service";

function avecUrl<T>(url: string | undefined, f: () => T): T {
  const avant = process.env.DATABASE_ACHATS_URL;
  if (url === undefined) delete process.env.DATABASE_ACHATS_URL;
  else process.env.DATABASE_ACHATS_URL = url;
  try {
    return f();
  } finally {
    if (avant === undefined) delete process.env.DATABASE_ACHATS_URL;
    else process.env.DATABASE_ACHATS_URL = avant;
  }
}

test("sans DATABASE_ACHATS_URL, l'application est inactive (le reste de l'API n'est pas touché)", () => {
  avecUrl(undefined, () => assert.equal(configurationAchats().ok, false));
});

test("une URL qui ne vise pas le schéma achats est refusée (protection des autres tables)", () => {
  for (const url of [
    "postgresql://u:p@h/demandes?sslmode=require",
    "postgresql://u:p@h/demandes?sslmode=require&schema=caisse",
    "postgresql://u:p@h/demandes?sslmode=require&schema=public",
    "postgresql://u:p@h/demandes?sslmode=require&schema=achats_test",
  ]) {
    avecUrl(url, () => assert.equal(configurationAchats().ok, false, url));
  }
  avecUrl("postgresql://u:p@h/demandes?sslmode=require&schema=achats", () => assert.equal(configurationAchats().ok, true));
});

test("base non configurée : les routes /achats répondent 503", async () => {
  // Prisma relit le fichier .env à la création du client : on retire la variable après
  const s = new PrismaAchatsService();
  const avant = process.env.DATABASE_ACHATS_URL;
  delete process.env.DATABASE_ACHATS_URL;
  try {
    await s.onModuleInit();
    assert.equal(s.disponible, false);
    assert.throws(() => s.verifierDisponible(), ServiceUnavailableException);
  } finally {
    if (avant !== undefined) process.env.DATABASE_ACHATS_URL = avant;
  }
});
