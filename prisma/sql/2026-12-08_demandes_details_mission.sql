-- ============================================================
-- Base DEMANDES (Absences & Missions) — 8 décembre 2026
-- Détails des ordres de mission et commandes d'intervention
-- (personne missionnée, client, intitulé, tarif journalier,
-- intervenants, modalité, conditions particulières, contrat).
-- Ajout d'une colonne facultative : aucune donnée existante modifiée.
-- Rejouable sans risque.
-- ============================================================

ALTER TABLE "demandes_rh" ADD COLUMN IF NOT EXISTS "detailsMission" JSONB;
