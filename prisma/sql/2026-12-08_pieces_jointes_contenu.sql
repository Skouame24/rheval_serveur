-- ============================================================
-- Base DEMANDES (Absences & Missions) — 8 décembre 2026
-- Pièces jointes (certificat médical, justificatifs) : contenu du
-- fichier stocké en base. Colonne facultative, rejouable sans risque.
-- ============================================================

ALTER TABLE "pieces_jointes_demande" ADD COLUMN IF NOT EXISTS "contenu" BYTEA;
