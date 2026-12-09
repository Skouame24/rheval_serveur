-- ============================================================
-- Pièces de caisse : 3e processus « Remboursement de frais »
-- (dépense professionnelle déjà payée par le salarié, remboursée par la caisse).
-- Circuit PROVISOIRE, à valider avec la DFC : il reprend celui de la dépense
-- (justificatifs obligatoires, refus → étape précédente, traitement par le Comptable).
-- Modifiable ensuite dans l'application : Réglages → circuit « Remboursement de frais ».
-- Sans effet si le circuit existe déjà.
-- ============================================================
INSERT INTO caisse.circuits_caisse ("id", "typeDemande", "regleRefus", "roleAval", "justificatifsObligatoires", "etapes", "updatedAt") VALUES
  (gen_random_uuid()::text, 'REMBOURSEMENT', 'RETOUR_ETAPE_PRECEDENTE', 'COMPTABLE', true,
   '[{"ordre":1,"role":"SUPERIEUR"},{"ordre":2,"role":"TRESORIER"},{"ordre":3,"role":"DFC"},{"ordre":4,"role":"DG"}]', now())
ON CONFLICT ("typeDemande") DO NOTHING;
