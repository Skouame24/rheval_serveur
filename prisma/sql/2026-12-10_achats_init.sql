-- ============================================================
-- Application Demandes d'achat : création du schéma "achats".
-- À exécuter UNE fois sur la base qui recevra DATABASE_ACHATS_URL
-- (la base Demandes convient : le schéma est séparé).
-- Tout est dans une transaction : en cas d'erreur, rien n'est créé.
-- Ne crée et ne supprime rien en dehors du schéma "achats".
-- ============================================================
BEGIN;
CREATE SCHEMA IF NOT EXISTS achats;
SET LOCAL search_path TO achats;

-- CreateEnum
CREATE TYPE "StatutDemande" AS ENUM ('BROUILLON', 'SOUMISE', 'EN_VALIDATION_N1', 'EN_VALIDATION_RH', 'EN_CHIFFRAGE', 'EN_VALIDATION_FINANCE', 'EN_VALIDATION_DG', 'APPROUVEE', 'COMMANDEE', 'RECEPTIONNEE', 'LIVREE', 'RETOURNEE', 'REJETEE', 'ANNULEE', 'EXPIREE');

-- CreateEnum
CREATE TYPE "Urgence" AS ENUM ('BASSE', 'NORMALE', 'HAUTE', 'CRITIQUE');

-- CreateEnum
CREATE TYPE "RoleEtape" AS ENUM ('N1', 'RH', 'ACHATS', 'FINANCE', 'DG');

-- CreateEnum
CREATE TYPE "Decision" AS ENUM ('VALIDE', 'RETOUR', 'REJET');

-- CreateEnum
CREATE TYPE "CibleRetour" AS ENUM ('DEMANDEUR', 'ACHATS');

-- CreateEnum
CREATE TYPE "StatutEngagement" AS ENUM ('ACTIF', 'LIBERE');

-- CreateEnum
CREATE TYPE "Conformite" AS ENUM ('CONFORME', 'NON_CONFORME', 'PARTIELLE');

-- CreateEnum
CREATE TYPE "TypePiece" AS ENUM ('DEVIS', 'BON_COMMANDE', 'BON_LIVRAISON', 'PV_REMISE', 'AUTRE');

-- CreateTable
CREATE TABLE "parametres" (
    "cle" TEXT NOT NULL,
    "valeur" JSONB NOT NULL,
    "description" TEXT NOT NULL,
    "modifieParId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "parametres_pkey" PRIMARY KEY ("cle")
);

-- CreateTable
CREATE TABLE "habilitations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userNom" TEXT,
    "role" TEXT NOT NULL,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "creeParId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "habilitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compteurs" (
    "cle" TEXT NOT NULL,
    "dernier" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "compteurs_pkey" PRIMARY KEY ("cle")
);

-- CreateTable
CREATE TABLE "categories_article" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "libelle" TEXT NOT NULL,
    "validationRhRequise" BOOLEAN NOT NULL DEFAULT true,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "ordre" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "categories_article_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "circuits" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "circuits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "etapes_circuit" (
    "id" TEXT NOT NULL,
    "circuitId" TEXT NOT NULL,
    "ordre" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "role" "RoleEtape" NOT NULL,
    "statutAssocie" "StatutDemande" NOT NULL,
    "conditionRh" BOOLEAN NOT NULL DEFAULT false,
    "seuilMin" BIGINT,
    "delaiRelanceHeures" INTEGER,
    "delaiEscaladeHeures" INTEGER,
    "delaiExpirationHeures" INTEGER,

    CONSTRAINT "etapes_circuit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delegations" (
    "id" TEXT NOT NULL,
    "delegantId" TEXT NOT NULL,
    "delegantNom" TEXT,
    "delegataireId" TEXT NOT NULL,
    "delegataireNom" TEXT,
    "role" "RoleEtape",
    "debut" TIMESTAMP(3) NOT NULL,
    "fin" TIMESTAMP(3) NOT NULL,
    "motif" TEXT,
    "creeParId" TEXT NOT NULL,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delegations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "demandes_besoin" (
    "id" TEXT NOT NULL,
    "numero" TEXT,
    "demandeurId" TEXT NOT NULL,
    "demandeurNom" TEXT,
    "beneficiaireId" TEXT NOT NULL,
    "beneficiaireNom" TEXT,
    "superieurId" TEXT,
    "superieurNom" TEXT,
    "departement" TEXT,
    "justification" TEXT NOT NULL,
    "urgence" "Urgence" NOT NULL DEFAULT 'NORMALE',
    "dateSouhaitee" DATE,
    "statut" "StatutDemande" NOT NULL DEFAULT 'BROUILLON',
    "circuitId" TEXT,
    "etapeCourante" INTEGER,
    "montantRetenu" BIGINT,
    "montantFige" BIGINT,
    "devise" TEXT NOT NULL DEFAULT 'XOF',
    "echeanceEtape" TIMESTAMP(3),
    "relancesEnvoyees" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "soumiseLe" TIMESTAMP(3),
    "clotureeLe" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "demandes_besoin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lignes_besoin" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "categorieId" TEXT NOT NULL,
    "designation" TEXT NOT NULL,
    "quantite" INTEGER NOT NULL,
    "specifications" TEXT,
    "ordre" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "lignes_besoin_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "validations" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "etapeId" TEXT NOT NULL,
    "role" "RoleEtape" NOT NULL,
    "valideurId" TEXT NOT NULL,
    "valideurNom" TEXT,
    "agissantPourId" TEXT,
    "decision" "Decision" NOT NULL,
    "cibleRetour" "CibleRetour",
    "motif" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "validations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "historique_statuts" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "de" "StatutDemande",
    "vers" "StatutDemande" NOT NULL,
    "action" TEXT NOT NULL,
    "acteurId" TEXT NOT NULL,
    "acteurNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "historique_statuts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chiffrages" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "montantTtc" BIGINT NOT NULL,
    "fournisseurRetenu" TEXT NOT NULL,
    "acheteurId" TEXT NOT NULL,
    "acheteurNom" TEXT,
    "commentaire" TEXT,
    "alternativeProposee" BOOLEAN NOT NULL DEFAULT false,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chiffrages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lignes_budgetaires" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "libelle" TEXT NOT NULL,
    "exercice" INTEGER NOT NULL,
    "departement" TEXT,
    "dotation" BIGINT NOT NULL,
    "consomme" BIGINT NOT NULL DEFAULT 0,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lignes_budgetaires_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "engagements" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "ligneId" TEXT NOT NULL,
    "montant" BIGINT NOT NULL,
    "statut" "StatutEngagement" NOT NULL DEFAULT 'ACTIF',
    "financeId" TEXT NOT NULL,
    "financeNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "libereLe" TIMESTAMP(3),
    "motifLiberation" TEXT,

    CONSTRAINT "engagements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bons_commande" (
    "id" TEXT NOT NULL,
    "numero" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "chiffrageId" TEXT NOT NULL,
    "montant" BIGINT NOT NULL,
    "fournisseur" TEXT NOT NULL,
    "emisParId" TEXT NOT NULL,
    "emisParNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bons_commande_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receptions" (
    "id" TEXT NOT NULL,
    "bonCommandeId" TEXT NOT NULL,
    "dateReception" DATE NOT NULL,
    "conformite" "Conformite" NOT NULL,
    "commentaire" TEXT,
    "receptionneParId" TEXT NOT NULL,
    "receptionneParNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "remises" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "receptionId" TEXT,
    "beneficiaireId" TEXT NOT NULL,
    "beneficiaireNom" TEXT,
    "dateRemise" DATE NOT NULL,
    "remisParId" TEXT NOT NULL,
    "remisParNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "remises_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "articles_inventaire" (
    "id" TEXT NOT NULL,
    "codeInventaire" TEXT NOT NULL,
    "numeroSerie" TEXT,
    "designation" TEXT NOT NULL,
    "affecteA" TEXT NOT NULL,
    "remiseId" TEXT,

    CONSTRAINT "articles_inventaire_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pieces_jointes" (
    "id" TEXT NOT NULL,
    "demandeId" TEXT NOT NULL,
    "chiffrageId" TEXT,
    "type" "TypePiece" NOT NULL,
    "nomFichier" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "tailleOctets" INTEGER NOT NULL,
    "hashSha256" TEXT NOT NULL,
    "contenu" BYTEA NOT NULL,
    "deposeParId" TEXT NOT NULL,
    "deposeParNom" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pieces_jointes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "journal_audit" (
    "id" TEXT NOT NULL,
    "acteurId" TEXT NOT NULL,
    "acteurNom" TEXT,
    "agissantPourId" TEXT,
    "action" TEXT NOT NULL,
    "objet" TEXT NOT NULL,
    "objetId" TEXT,
    "ip" TEXT,
    "avant" JSONB,
    "apres" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "habilitations_role_idx" ON "habilitations"("role");

-- CreateIndex
CREATE UNIQUE INDEX "habilitations_userId_role_key" ON "habilitations"("userId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "categories_article_code_key" ON "categories_article"("code");

-- CreateIndex
CREATE UNIQUE INDEX "circuits_code_version_key" ON "circuits"("code", "version");

-- CreateIndex
CREATE UNIQUE INDEX "etapes_circuit_circuitId_ordre_key" ON "etapes_circuit"("circuitId", "ordre");

-- CreateIndex
CREATE INDEX "delegations_delegantId_debut_fin_idx" ON "delegations"("delegantId", "debut", "fin");

-- CreateIndex
CREATE INDEX "delegations_delegataireId_idx" ON "delegations"("delegataireId");

-- CreateIndex
CREATE UNIQUE INDEX "demandes_besoin_numero_key" ON "demandes_besoin"("numero");

-- CreateIndex
CREATE INDEX "demandes_besoin_statut_idx" ON "demandes_besoin"("statut");

-- CreateIndex
CREATE INDEX "demandes_besoin_demandeurId_idx" ON "demandes_besoin"("demandeurId");

-- CreateIndex
CREATE INDEX "demandes_besoin_superieurId_idx" ON "demandes_besoin"("superieurId");

-- CreateIndex
CREATE INDEX "demandes_besoin_statut_echeanceEtape_idx" ON "demandes_besoin"("statut", "echeanceEtape");

-- CreateIndex
CREATE INDEX "validations_demandeId_createdAt_idx" ON "validations"("demandeId", "createdAt");

-- CreateIndex
CREATE INDEX "historique_statuts_demandeId_createdAt_idx" ON "historique_statuts"("demandeId", "createdAt");

-- CreateIndex
CREATE INDEX "chiffrages_demandeId_actif_idx" ON "chiffrages"("demandeId", "actif");

-- CreateIndex
CREATE UNIQUE INDEX "lignes_budgetaires_code_exercice_key" ON "lignes_budgetaires"("code", "exercice");

-- CreateIndex
CREATE INDEX "engagements_demandeId_idx" ON "engagements"("demandeId");

-- CreateIndex
CREATE UNIQUE INDEX "bons_commande_numero_key" ON "bons_commande"("numero");

-- CreateIndex
CREATE UNIQUE INDEX "articles_inventaire_codeInventaire_key" ON "articles_inventaire"("codeInventaire");

-- CreateIndex
CREATE INDEX "pieces_jointes_demandeId_type_idx" ON "pieces_jointes"("demandeId", "type");

-- CreateIndex
CREATE INDEX "journal_audit_objet_objetId_idx" ON "journal_audit"("objet", "objetId");

-- CreateIndex
CREATE INDEX "journal_audit_createdAt_idx" ON "journal_audit"("createdAt");

-- AddForeignKey
ALTER TABLE "etapes_circuit" ADD CONSTRAINT "etapes_circuit_circuitId_fkey" FOREIGN KEY ("circuitId") REFERENCES "circuits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "demandes_besoin" ADD CONSTRAINT "demandes_besoin_circuitId_fkey" FOREIGN KEY ("circuitId") REFERENCES "circuits"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lignes_besoin" ADD CONSTRAINT "lignes_besoin_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lignes_besoin" ADD CONSTRAINT "lignes_besoin_categorieId_fkey" FOREIGN KEY ("categorieId") REFERENCES "categories_article"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validations" ADD CONSTRAINT "validations_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "validations" ADD CONSTRAINT "validations_etapeId_fkey" FOREIGN KEY ("etapeId") REFERENCES "etapes_circuit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "historique_statuts" ADD CONSTRAINT "historique_statuts_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chiffrages" ADD CONSTRAINT "chiffrages_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "engagements" ADD CONSTRAINT "engagements_ligneId_fkey" FOREIGN KEY ("ligneId") REFERENCES "lignes_budgetaires"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bons_commande" ADD CONSTRAINT "bons_commande_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bons_commande" ADD CONSTRAINT "bons_commande_chiffrageId_fkey" FOREIGN KEY ("chiffrageId") REFERENCES "chiffrages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receptions" ADD CONSTRAINT "receptions_bonCommandeId_fkey" FOREIGN KEY ("bonCommandeId") REFERENCES "bons_commande"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remises" ADD CONSTRAINT "remises_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remises" ADD CONSTRAINT "remises_receptionId_fkey" FOREIGN KEY ("receptionId") REFERENCES "receptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "articles_inventaire" ADD CONSTRAINT "articles_inventaire_remiseId_fkey" FOREIGN KEY ("remiseId") REFERENCES "remises"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pieces_jointes" ADD CONSTRAINT "pieces_jointes_demandeId_fkey" FOREIGN KEY ("demandeId") REFERENCES "demandes_besoin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pieces_jointes" ADD CONSTRAINT "pieces_jointes_chiffrageId_fkey" FOREIGN KEY ("chiffrageId") REFERENCES "chiffrages"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Journal d'audit en ajout seul : toute modification ou suppression est refusée par la base
CREATE OR REPLACE FUNCTION achats.journal_audit_immuable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Le journal d''audit des achats est en ajout seul';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER journal_audit_achats_immuable
  BEFORE UPDATE OR DELETE ON achats.journal_audit
  FOR EACH ROW EXECUTE FUNCTION achats.journal_audit_immuable();

-- Paramètres par défaut : hypothèses de travail de la note (section 12), modifiables ensuite
INSERT INTO achats.parametres ("cle", "valeur", "description", "updatedAt") VALUES
  ('achats.motif.longueur_min', '10', 'Nombre minimal de caractères du motif d''un retour ou d''un rejet', now()),
  ('achats.devis.nombre_min', '1', 'Nombre minimal de devis joints au chiffrage (point 4)', now()),
  ('achats.bc.tolerance_pct', '0', 'Écart toléré entre le bon de commande et le montant validé par la Finance, en % (au-delà : retour Finance)', now()),
  ('documents.taille_max_mo', '10', 'Taille maximale d''une pièce jointe, en Mo', now())
ON CONFLICT ("cle") DO NOTHING;

-- Catégories d'articles de départ : la RH valide toutes les catégories tant que le point 2 n'est pas tranché
INSERT INTO achats.categories_article ("id", "code", "libelle", "validationRhRequise", "ordre") VALUES
  (gen_random_uuid()::text, 'INFORMATIQUE', 'Informatique (ordinateur, écran, accessoires)', true, 1),
  (gen_random_uuid()::text, 'TELEPHONIE',   'Téléphonie', true, 2),
  (gen_random_uuid()::text, 'MOBILIER',     'Mobilier', true, 3),
  (gen_random_uuid()::text, 'AUTRE',        'Autre équipement', true, 4)
ON CONFLICT ("code") DO NOTHING;

-- Circuit par défaut (note, § 4.1) : N+1 → RH → chiffrage Achats → Finance → DG (seuil non retenu : jamais déclenchée)
WITH c AS (
  INSERT INTO achats.circuits ("id", "code", "version") VALUES (gen_random_uuid()::text, 'DEMANDE_BESOIN', 1)
  ON CONFLICT ("code", "version") DO NOTHING
  RETURNING "id"
)
INSERT INTO achats.etapes_circuit ("id", "circuitId", "ordre", "code", "role", "statutAssocie", "conditionRh", "seuilMin")
SELECT gen_random_uuid()::text, c."id", e.ordre, e.code, e.role::achats."RoleEtape", e.statut::achats."StatutDemande", e.cond, NULL
FROM c, (VALUES
  (1, 'N1',        'N1',      'EN_VALIDATION_N1',      false),
  (2, 'RH',        'RH',      'EN_VALIDATION_RH',      true),
  (3, 'CHIFFRAGE', 'ACHATS',  'EN_CHIFFRAGE',          false),
  (4, 'FINANCE',   'FINANCE', 'EN_VALIDATION_FINANCE', false),
  (5, 'DG',        'DG',      'EN_VALIDATION_DG',      false)
) AS e(ordre, code, role, statut, cond);

COMMIT;
