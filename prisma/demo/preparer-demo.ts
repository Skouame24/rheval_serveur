// ============================================================
// prisma/demo/preparer-demo.ts
// Prépare une BASE DE DÉMONSTRATION pour les formations et le manuel :
// vide la base puis crée l'organisation fictive de comptes-demo.json
// (DG, DRH, RH, Directeur N+2, Responsable N+1, 2 salariés, Admin).
//
// VERROUS (le script s'arrête si l'un d'eux manque) :
//   1. ENVIRONNEMENT=demo doit être défini ;
//   2. l'option --confirmer doit être passée ;
//   3. les bases de PRODUCTION sont refusées (liste ci-dessous).
//
// Usage (sur la copie de démo uniquement) :
//   ENVIRONNEMENT=demo npm run demo:preparer -- --confirmer
// Les identifiants doivent rester ceux du portail (rheval/lib/server/comptes-demo.json).
// ============================================================

// Le même .env que Prisma : les verrous vérifient exactement la base qui sera touchée
import 'dotenv/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { PrismaClient as PrismaDemandesClient } from '@prisma-demandes/client';
import { PrismaClient as PrismaCaisseClient } from '@prisma-caisse/client';

/** Hôtes Neon des bases de production : jamais touchés par ce script */
const BASES_PRODUCTION = ['ep-withered-mountain', 'ep-sweet-smoke'];

/** Tables de l'évaluation, vidées avant de créer les comptes fictifs */
const TABLES = [
  'bonus_commissions', 'competences', 'feedbacks_360', 'suggestions', 'formations', 'indicateurs',
  'objectifs', 'historique_evaluation', 'evaluations', 'fiches_evaluation', 'notifications',
  'preferences_notifications', 'avis_assistant', 'cycles_evaluation', 'utilisateurs_cache',
];

/** Tables Absences & Missions vidées (les types de demandes restent) */
const TABLES_DEMANDES = ['validations_demande', 'pieces_jointes_demande', 'historique_demande', 'demandes_rh', 'soldes_conges', 'historique_soldes', 'credits_recuperation'];

interface CompteDemo {
  cle: string; id: string; prenom: string; nom: string; email: string; poste: string;
  departement: string; role: string; isCodir: boolean; managerCle: string | null;
  matricule: string; telephone: string; anniversaire: [number, number];
  rolesCaisse?: string[];
}

/** Tables Pièces de caisse vidées (les circuits restent) */
const TABLES_CAISSE = ['journal_audit_caisse', 'ecritures_comptables', 'mouvements_caisse', 'pieces_caisse', 'validations_caisse', 'fichiers_caisse', 'demandes_caisse', 'habilitations_caisse', 'caisses', 'compteurs_caisse'];

function arreter(message: string): never {
  console.error(`\n⛔ ${message}\nAucune modification n'a été faite.\n`);
  process.exit(1);
}

function hote(url?: string): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

async function main() {
  if (process.env.ENVIRONNEMENT !== 'demo') arreter('ENVIRONNEMENT=demo est obligatoire.');
  if (!process.argv.includes('--confirmer')) arreter('Ajoutez --confirmer pour vider et préparer la base de démo.');

  const hoteEval = hote(process.env.DATABASE_URL);
  const hoteDemandes = hote(process.env.DATABASE_DEMANDES_URL);
  const hoteCaisse = hote(process.env.DATABASE_CAISSE_URL);
  if (!hoteEval) arreter('DATABASE_URL absent ou illisible.');
  if (hoteCaisse && !/[?&]schema=caisse(&|$)/.test(process.env.DATABASE_CAISSE_URL ?? '')) {
    arreter('DATABASE_CAISSE_URL doit se terminer par &schema=caisse.');
  }
  for (const h of [hoteEval, hoteDemandes, hoteCaisse].filter(Boolean)) {
    if (BASES_PRODUCTION.some((p) => h.startsWith(p))) {
      arreter(`${h} est une base de PRODUCTION. Ce script ne s'exécute que sur la copie de démo.`);
    }
  }

  const comptes = (JSON.parse(readFileSync(join(__dirname, 'comptes-demo.json'), 'utf-8')) as { comptes: CompteDemo[] }).comptes;
  const idParCle = new Map(comptes.map((c) => [c.cle, c.id]));

  console.log(`Base de démo : ${hoteEval}`);
  const prisma = new PrismaClient();
  try {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`);
    console.log('✓ Base de démo vidée');

    for (const c of comptes) {
      await prisma.utilisateurs_cache.create({
        data: {
          id_microsoft: c.id,
          matricule: c.matricule,
          nom: `${c.prenom} ${c.nom}`,
          email: c.email,
          poste: c.poste,
          departement: c.departement,
          role: c.role,
          isCodir: c.isCodir,
          telephone: c.telephone,
          managerId: c.managerCle ? idParCle.get(c.managerCle) ?? null : null,
          anniversaireJour: c.anniversaire?.[0] ?? null,
          anniversaireMois: c.anniversaire?.[1] ?? null,
          updatedAt: new Date(),
        },
      });
      const manager = comptes.find((m) => m.cle === c.managerCle);
      console.log(`✓ ${c.role.padEnd(8)} ${`${c.prenom} ${c.nom}`.padEnd(26)} ${manager ? `→ manager : ${manager.prenom} ${manager.nom}` : '(sommet)'}`);
    }

    console.log(`\n${comptes.length} comptes fictifs créés. Aucune campagne n'est ouverte :`);
    console.log('connectez-vous en DRH ou RH pour lancer la campagne (étape 1 du parcours).\n');
  } finally {
    await prisma.$disconnect();
  }

  // Absences & Missions (base demandes de démo, déjà vérifiée ci-dessus) : demandes et soldes
  // remis à zéro ; les types de demandes sont conservés.
  if (hoteDemandes) {
    const prismaDemandes = new PrismaDemandesClient();
    try {
      await prismaDemandes.$executeRawUnsafe(
        `TRUNCATE TABLE ${TABLES_DEMANDES.map((t) => `"${t}"`).join(', ')} CASCADE`,
      );
      const types = await prismaDemandes.types_demande.count();
      console.log(`✓ Absences & Missions : demandes et soldes vidés (${types} types de demande conservés)`);
      if (types === 0) console.log('  → Aucun type de demande : lancez « npm run db:types-demande ».');
    } catch (e) {
      console.log("⚠ Base demandes de démo non préparée (tables absentes ?) :");
      console.log('  lancez « npx prisma db push --schema=prisma/schema-demandes.prisma --skip-generate » puis « npm run db:types-demande ».');
      console.log(`  Détail : ${e instanceof Error ? e.message.split('\n').pop() : e}`);
    } finally {
      await prismaDemandes.$disconnect();
    }
  }

  if (hoteCaisse) await preparerCaisse(comptes);
  else console.log('ℹ DATABASE_CAISSE_URL absente : Pièces de caisse non préparées.');
}

/** Pièces de caisse : dossiers vidés, rôles financiers des comptes fictifs, une caisse vide à approvisionner */
async function preparerCaisse(comptes: CompteDemo[]) {
  const prismaCaisse = new PrismaCaisseClient();
  try {
    // Le journal d'audit refuse toute suppression (déclencheur) : on le suspend le temps du vidage de la démo
    await prismaCaisse.$transaction([
      prismaCaisse.$executeRawUnsafe('ALTER TABLE "journal_audit_caisse" DISABLE TRIGGER journal_audit_caisse_immuable'),
      prismaCaisse.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES_CAISSE.map((t) => `"${t}"`).join(', ')} CASCADE`),
      prismaCaisse.$executeRawUnsafe('ALTER TABLE "journal_audit_caisse" ENABLE TRIGGER journal_audit_caisse_immuable'),
    ]);
    for (const c of comptes) {
      for (const role of c.rolesCaisse ?? []) {
        await prismaCaisse.habilitations_caisse.create({ data: { userId: c.id, userNom: `${c.prenom} ${c.nom}`, role } });
      }
    }
    await prismaCaisse.caisses.create({ data: { libelle: 'Caisse siège' } });
    const circuits = await prismaCaisse.circuits_caisse.count();
    console.log(`✓ Pièces de caisse : dossiers vidés, rôles financiers attribués, « Caisse siège » créée (solde 0, à approvisionner par le trésorier)`);
    if (circuits === 0) console.log('  → Aucun circuit : exécutez prisma/sql/2026-12-08_caisse_init.sql sur la base de démo.');
  } catch (e) {
    console.log('⚠ Pièces de caisse non préparées (schéma caisse absent ?) : exécutez prisma/sql/2026-12-08_caisse_init.sql.');
    console.log(`  Détail : ${e instanceof Error ? e.message.split('\n').pop() : e}`);
  } finally {
    await prismaCaisse.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
