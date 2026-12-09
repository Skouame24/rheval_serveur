-- ============================================================
-- Application Pièces de caisse : création du schéma "caisse".
-- À exécuter UNE fois sur la base qui recevra DATABASE_CAISSE_URL
-- (la base Demandes convient : le schéma est séparé).
-- Tout est dans une transaction : en cas d'erreur, rien n'est créé.
-- Ne crée et ne supprime rien en dehors du schéma "caisse".
-- ============================================================
BEGIN;
CREATE SCHEMA IF NOT EXISTS caisse;
SET LOCAL search_path TO caisse;
-- CreateTable
CREATE TABLE "caisses" (
    "id" TEXT NOT NULL,
    "libelle" TEXT NOT NULL,
    "solde" BIGINT NOT NULL DEFAULT 0,
    "plafond" BIGINT,
    "devise" TEXT NOT NULL DEFAULT 'XOF',
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "caisses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "habilitations_caisse" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userNom" TEXT,
    "role" TEXT NOT NULL,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "creeParId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "habilitations_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "circuits_caisse" (
    "id" TEXT NOT NULL,
    "typeDemande" TEXT NOT NULL,
    "regleRefus" TEXT NOT NULL,
    "roleAval" TEXT NOT NULL,
    "justificatifsObligatoires" BOOLEAN NOT NULL DEFAULT false,
    "etapes" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "circuits_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "demandes_caisse" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "demandeurId" TEXT NOT NULL,
    "demandeurNom" TEXT,
    "superieurId" TEXT,
    "superieurNom" TEXT,
    "montant" BIGINT NOT NULL,
    "devise" TEXT NOT NULL DEFAULT 'XOF',
    "motif" TEXT NOT NULL,
    "beneficiaire" TEXT,
    "statut" TEXT NOT NULL DEFAULT 'BROUILLON',
    "etapeCourante" INTEGER NOT NULL DEFAULT 0,
    "circuit" JSONB,
    "caisseId" TEXT,
    "soumiseLe" TIMESTAMP(3),
    "approuveeLe" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "demandes_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fichiers_caisse" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "nature" TEXT NOT NULL,
    "nomFichier" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "tailleOctets" INTEGER NOT NULL,
    "hashSha256" TEXT NOT NULL,
    "contenu" BYTEA NOT NULL,
    "deposeParId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fichiers_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "validations_caisse" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "ordre" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "valideurId" TEXT NOT NULL,
    "valideurNom" TEXT,
    "decision" TEXT NOT NULL,
    "motif" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "validations_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pieces_caisse" (
    "id" TEXT NOT NULL,
    "numero" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "editeurId" TEXT NOT NULL,
    "editeurNom" TEXT,
    "editeeLe" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pieces_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mouvements_caisse" (
    "id" TEXT NOT NULL,
    "caisseId" TEXT NOT NULL,
    "demandeId" TEXT,
    "sens" TEXT NOT NULL,
    "montant" BIGINT NOT NULL,
    "soldeApres" BIGINT NOT NULL,
    "libelle" TEXT NOT NULL,
    "effectueParId" TEXT NOT NULL,
    "effectueParNom" TEXT,
    "beneficiaire" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mouvements_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ecritures_comptables" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "compte" TEXT,
    "libelle" TEXT NOT NULL,
    "montant" BIGINT NOT NULL,
    "comptableId" TEXT NOT NULL,
    "comptableNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ecritures_comptables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compteurs_caisse" (
    "cle" TEXT NOT NULL,
    "valeur" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "compteurs_caisse_pkey" PRIMARY KEY ("cle")
);

-- CreateTable
CREATE TABLE "journal_audit_caisse" (
    "id" TEXT NOT NULL,
    "acteurId" TEXT NOT NULL,
    "acteurNom" TEXT,
    "action" TEXT NOT NULL,
    "objet" TEXT NOT NULL,
    "objetId" TEXT,
    "ip" TEXT,
    "avant" JSONB,
    "apres" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_audit_caisse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "caisses_libelle_key" ON "caisses"("libelle");

-- CreateIndex
CREATE INDEX "habilitations_caisse_role_idx" ON "habilitations_caisse"("role");

-- CreateIndex
CREATE UNIQUE INDEX "habilitations_caisse_userId_role_key" ON "habilitations_caisse"("userId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "circuits_caisse_typeDemande_key" ON "circuits_caisse"("typeDemande");

-- CreateIndex
CREATE UNIQUE INDEX "demandes_caisse_reference_key" ON "demandes_caisse"("reference");

-- CreateIndex
CREATE INDEX "demandes_caisse_demandeurId_idx" ON "demandes_caisse"("demandeurId");

-- CreateIndex
CREATE INDEX "demandes_caisse_superieurId_idx" ON "demandes_caisse"("superieurId");

-- CreateIndex
CREATE INDEX "demandes_caisse_statut_idx" ON "demandes_caisse"("statut");

-- CreateIndex
CREATE INDEX "fichiers_caisse_demandeId_idx" ON "fichiers_caisse"("demandeId");

-- CreateIndex
CREATE INDEX "validations_caisse_demandeId_idx" ON "validations_caisse"("demandeId");

-- CreateIndex
CREATE UNIQUE INDEX "pieces_caisse_numero_key" ON "pieces_caisse"("numero");

-- CreateIndex
CREATE UNIQUE INDEX "pieces_caisse_demandeId_key" ON "pieces_caisse"("demandeId");

-- CreateIndex
CREATE UNIQUE INDEX "mouvements_caisse_demandeId_key" ON "mouvements_caisse"("demandeId");

-- CreateIndex
CREATE INDEX "mouvements_caisse_caisseId_createdAt_idx" ON "mouvements_caisse"("caisseId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ecritures_comptables_demandeId_key" ON "ecritures_comptables"("demandeId");

-- CreateIndex
CREATE INDEX "journal_audit_caisse_objet_objetId_idx" ON "journal_audit_caisse"("objet", "objetId");

-- CreateIndex
CREATE INDEX "journal_audit_caisse_createdAt_idx" ON "journal_audit_caisse"("createdAt");

-- AddForeignKey
ALTER TABLE "fichiers_caisse" ADD CONSTRAINT "fichiers_caisse_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_caisse"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validations_caisse" ADD CONSTRAINT "validations_caisse_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_caisse"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pieces_caisse" ADD CONSTRAINT "pieces_caisse_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_caisse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mouvements_caisse" ADD CONSTRAINT "mouvements_caisse_caisseId_fkey" FOREIGN KEY ("caisseId") REFERENCES "caisses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ecritures_comptables" ADD CONSTRAINT "ecritures_comptables_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_caisse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Journal d'audit en ajout seul : toute modification ou suppression est refusée par la base
CREATE OR REPLACE FUNCTION caisse.journal_audit_immuable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Le journal d''audit de la caisse est en ajout seul';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER journal_audit_caisse_immuable
  BEFORE UPDATE OR DELETE ON caisse.journal_audit_caisse
  FOR EACH ROW EXECUTE FUNCTION caisse.journal_audit_immuable();

-- Circuits par défaut, tels que décrits par les schémas métier de la DFC
INSERT INTO caisse.circuits_caisse ("id", "typeDemande", "regleRefus", "roleAval", "justificatifsObligatoires", "etapes", "updatedAt") VALUES
  (gen_random_uuid()::text, 'AVANCE',  'RETOUR_DEMANDEUR',        'CAISSIER',  false,
   '[{"ordre":1,"role":"SUPERIEUR"},{"ordre":2,"role":"TRESORIER"},{"ordre":3,"role":"DFC"},{"ordre":4,"role":"DG"}]', now()),
  (gen_random_uuid()::text, 'DEPENSE', 'RETOUR_ETAPE_PRECEDENTE', 'COMPTABLE', true,
   '[{"ordre":1,"role":"SUPERIEUR"},{"ordre":2,"role":"TRESORIER"},{"ordre":3,"role":"DFC"},{"ordre":4,"role":"DG"}]', now()),
  -- Remboursement de frais : circuit provisoire calqué sur la dépense, à valider avec la DFC
  (gen_random_uuid()::text, 'REMBOURSEMENT', 'RETOUR_ETAPE_PRECEDENTE', 'COMPTABLE', true,
   '[{"ordre":1,"role":"SUPERIEUR"},{"ordre":2,"role":"TRESORIER"},{"ordre":3,"role":"DFC"},{"ordre":4,"role":"DG"}]', now())
ON CONFLICT ("typeDemande") DO NOTHING;

COMMIT;
