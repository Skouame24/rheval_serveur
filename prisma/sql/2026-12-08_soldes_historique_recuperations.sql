-- ============================================================
-- Base DEMANDES (Absences & Missions) — 8 décembre 2026
-- 1. Historique des modifications de soldes par la RH
-- 2. Crédits de jours de récupération
-- Tables nouvelles : aucune donnée existante modifiée. Rejouable sans risque.
-- ============================================================

CREATE TABLE IF NOT EXISTS "historique_soldes" (
  "id"              TEXT PRIMARY KEY,
  "salarieId"       TEXT NOT NULL,
  "annee"           INTEGER NOT NULL,
  "ancienAcquis"    DECIMAL(5,2),
  "nouveauAcquis"   DECIMAL(5,2) NOT NULL,
  "ancienReliquat"  DECIMAL(5,2),
  "nouveauReliquat" DECIMAL(5,2) NOT NULL,
  "motif"           TEXT NOT NULL,
  "source"          TEXT NOT NULL DEFAULT 'AJUSTEMENT',
  "auteurNom"       TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "historique_soldes_salarieId_annee_idx" ON "historique_soldes" ("salarieId", "annee");

CREATE TABLE IF NOT EXISTS "credits_recuperation" (
  "id"        TEXT PRIMARY KEY,
  "salarieId" TEXT NOT NULL,
  "annee"     INTEGER NOT NULL,
  "jours"     DECIMAL(4,1) NOT NULL,
  "motif"     TEXT NOT NULL,
  "auteurNom" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "credits_recuperation_salarieId_annee_idx" ON "credits_recuperation" ("salarieId", "annee");
