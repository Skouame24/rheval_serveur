-- ============================================================
-- Base DEMANDES (Absences & Missions) — 8 décembre 2026
-- Jours fériés à date variable saisis par la RH (Aïd el-Fitr,
-- Tabaski, Maouloud, Nuit du Destin, jours exceptionnels).
-- Rejouable sans risque.
-- ============================================================

CREATE TABLE IF NOT EXISTS "jours_feries" (
  "id"         TEXT PRIMARY KEY,
  "date"       DATE NOT NULL,
  "libelle"    TEXT NOT NULL,
  "creeParNom" TEXT,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "jours_feries_date_key" ON "jours_feries" ("date");
